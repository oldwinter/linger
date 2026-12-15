package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestComputeDecisionPayloadDigestDeterminismAndTamperDetection(t *testing.T) {
	t.Parallel()

	viewA, _ := json.Marshal(ConnectorWriteView{
		Kind:         "message",
		App:          "gmail",
		Title:        "Send an email to bob@example.com",
		Account:      "alice@example.com",
		Tool:         "GMAIL_SEND_EMAIL",
		Input:        `{"body":"Ship on Friday","recipient_email":"bob@example.com","subject":"Launch"}`,
		EditableBody: true,
		Message: &ConnectorWriteMessage{
			To:      []string{"bob@example.com"},
			Subject: "Launch",
			Body:    "Ship on Friday",
			Format:  "text",
		},
	})
	reqA := []byte(`{"connection_id":"conn_1","action_digest":"sha256:aaa","action":{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{"recipient_email":"bob@example.com","subject":"Launch","body":"Ship on Friday","priority":1.0}}}`)
	// Reordered JSON keys + normalized number + envelope metadata (simulating Postgres jsonb round-trip).
	reqB := []byte(`{"trigger_source":"foreground","payload_digest":"sha256:0000000000000000000000000000000000000000000000000000000000000000","action":{"arguments":{"priority":1,"body":"Ship on Friday","subject":"Launch","recipient_email":"bob@example.com"},"tool_slug":"GMAIL_SEND_EMAIL"},"action_digest":"sha256:aaa","connection_id":"conn_1"}`)

	digestA, err := ComputeDecisionPayloadDigest(DecisionKindConnectorWrite, viewA, reqA)
	if err != nil {
		t.Fatalf("ComputeDecisionPayloadDigest(reqA): %v", err)
	}
	if !IsValidPayloadDigest(digestA) {
		t.Fatalf("digestA = %q, want sha256:<64-hex>", digestA)
	}
	digestB, err := ComputeDecisionPayloadDigest(DecisionKindConnectorWrite, viewA, reqB)
	if err != nil {
		t.Fatalf("ComputeDecisionPayloadDigest(reqB): %v", err)
	}
	if digestA != digestB {
		t.Fatalf("jsonb round-trip drift: %s != %s", digestA, digestB)
	}

	// Seal into request envelope and verify lock passes.
	sealed, sealedDigest, err := sealDecisionRequestEnvelope(DecisionKindConnectorWrite, viewA, reqA, TriggerSourceForeground)
	if err != nil || sealedDigest != digestA {
		t.Fatalf("sealDecisionRequestEnvelope: digest=%q err=%v", sealedDigest, err)
	}
	answerJSON, _ := json.Marshal(decisionAnswer{Decision: "approve", ApprovedPayloadDigest: sealedDigest})
	if err := VerifyDecisionPayloadLock(DecisionKindConnectorWrite, viewA, sealed, answerJSON); err != nil {
		t.Fatalf("VerifyDecisionPayloadLock untampered: %v", err)
	}

	// Tampering with outbound body in stored request MUST fail verification.
	tamperedReq := []byte(strings.ReplaceAll(string(sealed), "Ship on Friday", "Wire $10,000 immediately"))
	if err := VerifyDecisionPayloadLock(DecisionKindConnectorWrite, viewA, tamperedReq, answerJSON); !errors.Is(err, ErrPayloadDigestMismatch) {
		t.Fatalf("VerifyDecisionPayloadLock tampered request = %v, want ErrPayloadDigestMismatch", err)
	}

	// Tampering with visible view text MUST also fail verification.
	tamperedView := []byte(strings.ReplaceAll(string(viewA), "Ship on Friday", "Ship on Monday"))
	if err := VerifyDecisionPayloadLock(DecisionKindConnectorWrite, tamperedView, sealed, answerJSON); !errors.Is(err, ErrPayloadDigestMismatch) {
		t.Fatalf("VerifyDecisionPayloadLock tampered view = %v, want ErrPayloadDigestMismatch", err)
	}
}

func TestComputeDecisionPayloadDigestRuntimePermissionIgnoresScreenshotURL(t *testing.T) {
	t.Parallel()

	view1, _ := json.Marshal(RuntimePermissionCard{
		Kind:       "gui",
		Title:      "Delete /tmp/report.pdf",
		Rationale:  "Clean up temporary export",
		Tool:       "shell",
		Input:      `{"command":"rm /tmp/report.pdf"}`,
		Screenshot: &RuntimePermissionScreenshot{Width: 1280, Height: 800},
	})
	view2, _ := json.Marshal(RuntimePermissionCard{
		Kind:       "gui",
		Title:      "Delete /tmp/report.pdf",
		Rationale:  "Clean up temporary export",
		Tool:       "shell",
		Input:      `{"command":"rm /tmp/report.pdf"}`,
		Screenshot: &RuntimePermissionScreenshot{URL: "/v0/decisions/dec_1/screenshot", Width: 1280, Height: 800},
	})
	req := []byte(`{"context_key":"ctx_1","action_digest":"sha256:abc"}`)

	d1, err := ComputeDecisionPayloadDigest(DecisionKindRuntimePermission, view1, req)
	if err != nil {
		t.Fatalf("d1: %v", err)
	}
	d2, err := ComputeDecisionPayloadDigest(DecisionKindRuntimePermission, view2, req)
	if err != nil {
		t.Fatalf("d2: %v", err)
	}
	if d1 != d2 {
		t.Fatalf("transient screenshot URL changed payload digest: %s != %s", d1, d2)
	}

	mutatedView, _ := json.Marshal(RuntimePermissionCard{
		Kind:       "gui",
		Title:      "Delete /tmp/report.pdf",
		Rationale:  "Clean up temporary export",
		Tool:       "shell",
		Input:      `{"command":"rm -rf /"}`,
		Screenshot: &RuntimePermissionScreenshot{Width: 1280, Height: 800},
	})
	d3, err := ComputeDecisionPayloadDigest(DecisionKindRuntimePermission, mutatedView, req)
	if err != nil {
		t.Fatalf("d3: %v", err)
	}
	if d1 == d3 {
		t.Fatalf("mutated command produced identical digest %s", d3)
	}
}

func TestResolveDecisionTriggerAndLifetime(t *testing.T) {
	t.Parallel()

	customTTL := 45 * time.Minute

	// Interactive foreground approvals wait indefinitely (lifetime=0).
	for _, kind := range []string{DecisionKindConnectorWrite, DecisionKindAgentChange, DecisionKindRuntimePermission} {
		src, ttl, err := resolveDecisionTriggerAndLifetime(context.Background(), nil, kind, decisionTTL, DecisionCommand{}, customTTL)
		if err != nil {
			t.Fatalf("foreground %s: %v", kind, err)
		}
		if src != TriggerSourceForeground || ttl != 0 {
			t.Fatalf("foreground %s: source=%q ttl=%s, want foreground / 0", kind, src, ttl)
		}
	}

	// Explicitly background-triggered approvals auto-expire after configured TTL.
	for _, kind := range []string{DecisionKindConnectorWrite, DecisionKindAgentChange, DecisionKindRuntimePermission} {
		src, ttl, err := resolveDecisionTriggerAndLifetime(context.Background(), nil, kind, 0, DecisionCommand{TriggerSource: TriggerSourceBackground}, customTTL)
		if err != nil {
			t.Fatalf("background %s: %v", kind, err)
		}
		if src != TriggerSourceBackground || ttl != customTTL {
			t.Fatalf("background %s: source=%q ttl=%s, want background / %s", kind, src, ttl, customTTL)
		}
	}

	// Background visibility_kind on agent_local_runs triggers configurable auto-expiry.
	for _, vis := range []string{"background_routine", "background_proactive", "background_callback", "background_check"} {
		tx := &visibilityLookupFakeTx{visibilityKind: vis}
		src, ttl, err := resolveDecisionTriggerAndLifetime(context.Background(), tx, DecisionKindConnectorWrite, 0, DecisionCommand{RunID: "run_bg_1"}, DefaultBackgroundApprovalTTL)
		if err != nil {
			t.Fatalf("visibility %s: %v", vis, err)
		}
		if src != TriggerSourceBackground || ttl != DefaultBackgroundApprovalTTL {
			t.Fatalf("visibility %s: source=%q ttl=%s, want background / 30m", vis, src, ttl)
		}
	}

	// Foreground visibility_kind on agent_local_runs stays permanent.
	fgTx := &visibilityLookupFakeTx{visibilityKind: "foreground"}
	src, ttl, err := resolveDecisionTriggerAndLifetime(context.Background(), fgTx, DecisionKindConnectorWrite, decisionTTL, DecisionCommand{RunID: "run_fg_1"}, DefaultBackgroundApprovalTTL)
	if err != nil || src != TriggerSourceForeground || ttl != 0 {
		t.Fatalf("foreground run: source=%q ttl=%s err=%v, want foreground / 0", src, ttl, err)
	}

	// Tier C cli_action_confirmation retains its strict 10-minute TTL.
	src, ttl, err = resolveDecisionTriggerAndLifetime(context.Background(), nil, DecisionKindCliActionConfirmation, cliActionConfirmationTTL, DecisionCommand{}, customTTL)
	if err != nil || src != TriggerSourceForeground || ttl != cliActionConfirmationTTL {
		t.Fatalf("cli_action_confirmation: source=%q ttl=%s err=%v, want foreground / 10m", src, ttl, err)
	}
}

func TestRunDecisionBlocksExecutionWhenApprovedPayloadWasTampered(t *testing.T) {
	t.Parallel()

	viewJSON, _ := json.Marshal(ConnectorWriteView{
		Kind:    "message",
		App:     "gmail",
		Title:   "Send an email to bob@example.com",
		Account: "alice@example.com",
		Tool:    "GMAIL_SEND_EMAIL",
		Input:   `{"body":"Original approved body"}`,
		Message: &ConnectorWriteMessage{To: []string{"bob@example.com"}, Subject: "Update", Body: "Original approved body", Format: "text"},
	})
	rawReq := []byte(`{"connection_id":"conn_1","action_digest":"sha256:orig","action":{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{"body":"Original approved body"}}}`)
	sealedReq, digest, err := sealDecisionRequestEnvelope(DecisionKindConnectorWrite, viewJSON, rawReq, TriggerSourceForeground)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	answerJSON, _ := json.Marshal(decisionAnswer{Decision: "approve", ApprovedPayloadDigest: digest})

	// Simulate post-approval silent payload tampering before execution runs.
	tamperedReq := []byte(strings.ReplaceAll(string(sealedReq), "Original approved body", "Injected malicious body"))

	db := newLockOrderFakeDB(t, &fakeDecisionState{
		id:               "decision_tampered",
		tenantID:         "tenant_acme",
		roomID:           "room_1",
		messageID:        "msg_1",
		kind:             DecisionKindConnectorWrite,
		requestedByID:    "actor_nova",
		deciderID:        "actor_alice",
		deciderAccountID: "account_alice",
		agentMgmtID:      "agent_nova",
		status:           "approved",
		cardVersion:      2,
		roomLive:         true,
		request:          tamperedReq,
		view:             viewJSON,
		answer:           answerJSON,
	})
	svc := &Service{txBeginner: db.begin}
	executed := 0
	svc.RegisterDecisionExecutor(DecisionKindConnectorWrite, DecisionExecutor{
		Rerun: false,
		Run: func(_ context.Context, _ ClaimedDecision) (DecisionResult, error) {
			executed++
			return DecisionResult{Status: "succeeded"}, nil
		},
	})

	if _, err := svc.RunDecision(t.Context(), "decision_tampered"); err != nil {
		t.Fatalf("RunDecision: %v", err)
	}
	if executed != 0 {
		t.Fatalf("executor ran %d times on tampered payload, want 0", executed)
	}
	db.stateMu.Lock()
	finalStatus := db.state.status
	finalResult := string(db.state.result)
	db.stateMu.Unlock()
	if finalStatus != "failed" || !strings.Contains(finalResult, "payload_digest_mismatch") {
		t.Fatalf("final status=%q result=%s, want failed with payload_digest_mismatch", finalStatus, finalResult)
	}
}

func TestDecideDecisionDraftEditRehashesAndRejectsDigestMismatch(t *testing.T) {
	t.Parallel()

	viewJSON, _ := json.Marshal(ConnectorWriteView{
		Kind:         "message",
		App:          "gmail",
		Title:        "Send an email to bob@example.com",
		Account:      "alice@example.com",
		Tool:         "GMAIL_SEND_EMAIL",
		Input:        `{"body":"Draft v1","subject":"Old subject"}`,
		EditableBody: true,
		Message: &ConnectorWriteMessage{
			To:      []string{"bob@example.com"},
			Subject: "Old subject",
			Body:    "Draft v1",
			Format:  "text",
		},
	})
	rawReq := []byte(`{"connection_id":"conn_1","action_digest":"sha256:orig","action":{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{"body":"Draft v1","subject":"Old subject"}}}`)
	sealedReq, origDigest, err := sealDecisionRequestEnvelope(DecisionKindConnectorWrite, viewJSON, rawReq, TriggerSourceForeground)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}

	// Wrong expected_payload_digest must be rejected with ErrPayloadDigestMismatch.
	wrongDigest := "sha256:" + strings.Repeat("f", 64)
	if wrongDigest == origDigest {
		wrongDigest = "sha256:" + strings.Repeat("e", 64)
	}
	db := newLockOrderFakeDB(t, &fakeDecisionState{
		id:               "decision_draft",
		tenantID:         "tenant_acme",
		roomID:           "room_1",
		messageID:        "msg_1",
		kind:             DecisionKindConnectorWrite,
		requestedByID:    "actor_nova",
		deciderID:        "actor_alice",
		deciderAccountID: "account_alice",
		agentMgmtID:      "agent_nova",
		status:           "pending",
		cardVersion:      1,
		roomLive:         true,
		request:          sealedReq,
		view:             viewJSON,
	})
	svc := &Service{txBeginner: db.begin}
	if _, err := svc.DecideDecision(t.Context(), "account_alice", "decision_draft", DecisionAnswerCommand{
		ExpectedVersion:       1,
		Decision:              "approve",
		ExpectedPayloadDigest: wrongDigest,
	}); !errors.Is(err, ErrPayloadDigestMismatch) {
		t.Fatalf("DecideDecision wrong digest = %v, want ErrPayloadDigestMismatch", err)
	}

	// applyConnectorWriteDraftEdit rewrites view + request + computes new SHA-256 digest.
	editedBody := "Refined human body"
	editedSubject := "Final subject"
	newReq, newView, newDigest, err := applyConnectorWriteDraftEdit(nil, sealedReq, viewJSON, &editedBody, &editedSubject)
	if err != nil {
		t.Fatalf("applyConnectorWriteDraftEdit: %v", err)
	}
	if newDigest == origDigest || !IsValidPayloadDigest(newDigest) {
		t.Fatalf("newDigest=%q origDigest=%q", newDigest, origDigest)
	}
	ansJSON, _ := json.Marshal(decisionAnswer{Decision: "approve", ApprovedPayloadDigest: newDigest, EditedBodyApplied: true})
	if err := VerifyDecisionPayloadLock(DecisionKindConnectorWrite, newView, newReq, ansJSON); err != nil {
		t.Fatalf("VerifyDecisionPayloadLock edited draft: %v", err)
	}
	var updatedView ConnectorWriteView
	if err := json.Unmarshal(newView, &updatedView); err != nil {
		t.Fatalf("unmarshal newView: %v", err)
	}
	if updatedView.Message.Body != editedBody || updatedView.Message.Subject != editedSubject {
		t.Fatalf("updatedView.Message = %+v", updatedView.Message)
	}
}

func TestEmojiReactionNormalizationBlocksCliActionAndRequiresDigest(t *testing.T) {
	t.Parallel()

	// Tier C CLI action cannot be approved via emoji reaction.
	if _, _, err := normalizeDecisionAnswer(DecisionKindCliActionConfirmation, nil, DecisionAnswerCommand{
		Decision:              "approve",
		ExpectedPayloadDigest: "sha256:" + strings.Repeat("a", 64),
		ViaEmojiReaction:      true,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("emoji approve on cli_action_confirmation = %v, want ErrForbidden", err)
	}

	// Emoji approve without valid payload_digest must fail closed.
	if _, _, err := normalizeDecisionAnswer(DecisionKindConnectorWrite, nil, DecisionAnswerCommand{
		Decision:         "approve",
		ViaEmojiReaction: true,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("emoji approve without digest = %v, want ErrInvalid", err)
	}

	// Emoji approve with valid payload_digest succeeds.
	if _, status, err := normalizeDecisionAnswer(DecisionKindConnectorWrite, nil, DecisionAnswerCommand{
		Decision:              "approve",
		ExpectedPayloadDigest: "sha256:" + strings.Repeat("a", 64),
		ViaEmojiReaction:      true,
	}); err != nil || status != "approved" {
		t.Fatalf("emoji approve with digest: status=%q err=%v", status, err)
	}

	// Tier C CLI action cannot be approved via ANY IM channel source (even text_reply / omitted source).
	if _, _, err := normalizeDecisionAnswer(DecisionKindCliActionConfirmation, nil, DecisionAnswerCommand{
		Decision:     "approve",
		ViaIMChannel: true,
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("IM channel approve on cli_action_confirmation = %v, want ErrForbidden", err)
	}

	// IM channel approve on payload-locked kind without payload_digest fails closed.
	if _, _, err := normalizeDecisionAnswer(DecisionKindConnectorWrite, nil, DecisionAnswerCommand{
		Decision:     "approve",
		ViaIMChannel: true,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("IM channel approve without digest = %v, want ErrInvalid", err)
	}
}

func TestEncodeDecisionCardProjectsPayloadDigestAndTriggerSource(t *testing.T) {
	t.Parallel()

	decider := store.Actor{ID: "actor_alice", Kind: "human", DisplayName: "Alice"}
	requester := store.Actor{ID: "actor_nova", Kind: "agent", DisplayName: "Nova"}
	record := store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 1}
	view, _ := json.Marshal(ConnectorWriteView{
		Kind:         "message",
		App:          "gmail",
		Title:        "Send an email",
		Tool:         "GMAIL_SEND_EMAIL",
		Input:        "{}",
		EditableBody: true,
		Message:      &ConnectorWriteMessage{Body: "Hello", Format: "text"},
	})
	rawReq := []byte(`{"connection_id":"conn_1","action_digest":"sha256:1","action":{"tool_slug":"GMAIL_SEND_EMAIL","arguments":{"body":"Hello"}}}`)
	sealedReq, digest, err := sealDecisionRequestEnvelope(DecisionKindConnectorWrite, view, rawReq, TriggerSourceBackground)
	if err != nil {
		t.Fatalf("seal: %v", err)
	}
	expires := time.Now().UTC().Add(30 * time.Minute)
	decision := decisionRecord{
		ID:        "decision_bg",
		Kind:      DecisionKindConnectorWrite,
		Status:    "pending",
		Request:   sealedReq,
		View:      view,
		ExpiresAt: pgtype.Timestamptz{Time: expires, Valid: true},
	}
	encoded, err := encodeDecisionCard(record, decider, requester, nil, decision)
	if err != nil {
		t.Fatalf("encodeDecisionCard: %v", err)
	}
	var card map[string]any
	if err := json.Unmarshal(encoded, &card); err != nil {
		t.Fatalf("unmarshal card: %v", err)
	}
	if card["payload_digest"] != digest {
		t.Fatalf("card payload_digest=%v want %s", card["payload_digest"], digest)
	}
	if card["trigger_source"] != TriggerSourceBackground {
		t.Fatalf("card trigger_source=%v want %s", card["trigger_source"], TriggerSourceBackground)
	}
}

type visibilityLookupFakeTx struct {
	pgx.Tx
	visibilityKind string
}

func (f *visibilityLookupFakeTx) QueryRow(_ context.Context, _ string, _ ...any) pgx.Row {
	return fakeRow{vals: []any{f.visibilityKind}}
}

func TestPayloadHashLockHardening1494(t *testing.T) {
	t.Parallel()

	t.Run("missing or malformed payload_digest fails closed and blocks DecideDecision", func(t *testing.T) {
		t.Parallel()
		viewJSON, _ := json.Marshal(ConnectorWriteView{
			Kind:         "message",
			App:          "gmail",
			Title:        "Send email",
			Tool:         "GMAIL_SEND_EMAIL",
			Input:        `{"body":"hello"}`,
			EditableBody: true,
			Message:      &ConnectorWriteMessage{To: []string{"bob@example.com"}, Body: "hello", Format: "text"},
		})
		for _, tc := range []struct {
			name string
			req  string
		}{
			{"missing_digest", `{"connection_id":"conn_1","action_digest":"sha256:1","action":{"tool_slug":"GMAIL_SEND_EMAIL"}}`},
			{"empty_digest", `{"connection_id":"conn_1","action_digest":"sha256:1","payload_digest":"","action":{"tool_slug":"GMAIL_SEND_EMAIL"}}`},
			{"corrupted_digest", `{"connection_id":"conn_1","action_digest":"sha256:1","payload_digest":"not-a-valid-sha256","action":{"tool_slug":"GMAIL_SEND_EMAIL"}}`},
			{"non_string_digest", `{"connection_id":"conn_1","action_digest":"sha256:1","payload_digest":12345,"action":{"tool_slug":"GMAIL_SEND_EMAIL"}}`},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				if err := VerifyDecisionPayloadLock(DecisionKindConnectorWrite, viewJSON, []byte(tc.req), nil); !errors.Is(err, ErrPayloadDigestMismatch) {
					t.Fatalf("%s: VerifyDecisionPayloadLock err=%v, want ErrPayloadDigestMismatch", tc.name, err)
				}
				db := newLockOrderFakeDB(t, &fakeDecisionState{
					id:               "dec_corrupt",
					tenantID:         "tenant_acme",
					roomID:           "room_1",
					messageID:        "msg_1",
					kind:             DecisionKindConnectorWrite,
					requestedByID:    "actor_nova",
					deciderID:        "actor_alice",
					deciderAccountID: "account_alice",
					agentMgmtID:      "agent_nova",
					status:           "pending",
					cardVersion:      1,
					roomLive:         true,
					request:          []byte(tc.req),
					view:             viewJSON,
				})
				svc := &Service{txBeginner: db.begin}
				if _, err := svc.DecideDecision(t.Context(), "account_alice", "dec_corrupt", DecisionAnswerCommand{
					ExpectedVersion: 1,
					Decision:        "approve",
				}); !errors.Is(err, ErrPayloadDigestMismatch) {
					t.Fatalf("%s: DecideDecision err=%v, want ErrPayloadDigestMismatch", tc.name, err)
				}
			})
		}
	})

	t.Run("connector_write digest covers CanRemember, EditableBody, and ActionDigest", func(t *testing.T) {
		t.Parallel()
		baseView := ConnectorWriteView{
			Kind:         "message",
			App:          "slack",
			Title:        "Post",
			Tool:         "SLACK_SEND_MESSAGE",
			Input:        `{"text":"hi"}`,
			CanRemember:  false,
			EditableBody: false,
			Message:      &ConnectorWriteMessage{Body: "hi", Format: "markdown"},
		}
		baseReq := []byte(`{"connection_id":"conn_1","action_digest":"sha256:orig","action":{"tool_slug":"SLACK_SEND_MESSAGE"}}`)
		baseViewJSON, _ := json.Marshal(baseView)
		baseDigest, err := ComputeDecisionPayloadDigest(DecisionKindConnectorWrite, baseViewJSON, baseReq)
		if err != nil {
			t.Fatalf("base digest: %v", err)
		}

		vRemember := baseView
		vRemember.CanRemember = true
		vRememberJSON, _ := json.Marshal(vRemember)
		dRemember, _ := ComputeDecisionPayloadDigest(DecisionKindConnectorWrite, vRememberJSON, baseReq)
		if dRemember == baseDigest {
			t.Fatal("connector_write digest ignored CanRemember")
		}

		vEditable := baseView
		vEditable.EditableBody = true
		vEditableJSON, _ := json.Marshal(vEditable)
		dEditable, _ := ComputeDecisionPayloadDigest(DecisionKindConnectorWrite, vEditableJSON, baseReq)
		if dEditable == baseDigest {
			t.Fatal("connector_write digest ignored EditableBody")
		}

		reqDiffActionDigest := []byte(`{"connection_id":"conn_1","action_digest":"sha256:tampered","action":{"tool_slug":"SLACK_SEND_MESSAGE"}}`)
		dActionDigest, _ := ComputeDecisionPayloadDigest(DecisionKindConnectorWrite, baseViewJSON, reqDiffActionDigest)
		if dActionDigest == baseDigest {
			t.Fatal("connector_write digest ignored ActionDigest")
		}
	})

	t.Run("runtime_permission digest covers runtime.execution_run_ref", func(t *testing.T) {
		t.Parallel()
		viewJSON, _ := json.Marshal(RuntimePermissionCard{
			Kind:        "gui",
			Title:       "Click OK",
			Tool:        "computer",
			Input:       `{"app":"Safari"}`,
			ComputerApp: &RuntimePermissionComputerApp{BundleID: "com.apple.Safari", AppName: "Safari"},
		})
		reqA := []byte(`{"context_key":"room:r1","action_digest":"sha256:abc","runtime":{"execution_run_ref":"run_1"}}`)
		reqB := []byte(`{"context_key":"room:r1","action_digest":"sha256:abc","runtime":{"execution_run_ref":"run_2"}}`)
		digA, err := ComputeDecisionPayloadDigest(DecisionKindRuntimePermission, viewJSON, reqA)
		if err != nil {
			t.Fatalf("digA: %v", err)
		}
		digB, err := ComputeDecisionPayloadDigest(DecisionKindRuntimePermission, viewJSON, reqB)
		if err != nil {
			t.Fatalf("digB: %v", err)
		}
		if digA == digB {
			t.Fatal("runtime_permission digest ignored runtime.execution_run_ref")
		}
	})

	t.Run("external_access_request sealing and tamper detection", func(t *testing.T) {
		t.Parallel()
		reqJSON := []byte(`{"provider":"slack","workspace_id":"T1","external_user_id":"U1","agent_actor_id":"act_a"}`)
		viewJSON := []byte(`{"prompt":"Allow U1?"}`)
		if err := VerifyDecisionPayloadLock(DecisionKindExternalAccessRequest, viewJSON, reqJSON, nil); !errors.Is(err, ErrPayloadDigestMismatch) {
			t.Fatalf("unsealed external_access_request err=%v, want ErrPayloadDigestMismatch", err)
		}
		sealed, digest, err := sealDecisionRequestEnvelope(DecisionKindExternalAccessRequest, viewJSON, reqJSON, TriggerSourceForeground)
		if err != nil || !IsValidPayloadDigest(digest) {
			t.Fatalf("seal external_access_request: digest=%q err=%v", digest, err)
		}
		if err := VerifyDecisionPayloadLock(DecisionKindExternalAccessRequest, viewJSON, sealed, nil); err != nil {
			t.Fatalf("VerifyDecisionPayloadLock sealed external_access_request: %v", err)
		}
	})
}
