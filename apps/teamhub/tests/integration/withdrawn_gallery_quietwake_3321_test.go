package integration_test

import (
	"bytes"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/permissionreview"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wrappedlingerx"
)

func TestWithdrawnQueuedMessageExcludedFromLibraryGalleryAndWrappedHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newAgentRunEnv(t, "http://agent-service.invalid")
	bob := seedPeerHuman(t, env)
	ctx := t.Context()

	runtime := agentruntimestate.New(env.pool)
	startRuntimeEpoch(t, runtime, "withdraw-3321-gallery-epoch")

	roomID := createPrivateRoom(t, env, alice, "Gallery Withdraw Room", "w3321-gallery-room")
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_bob", "member"); code != http.StatusOK {
		t.Fatalf("add Bob: %d %s", code, body)
	}
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add Agent: %d %s", code, body)
	}
	if _, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: acmeOfficialAgentManagementID, RoomID: roomID}, TargetResidency: "active",
	}); err != nil {
		t.Fatalf("EnsureContext: %v", err)
	}

	pngBytes := encodeGalleryIntegrationPNG(t, 320, 240)
	normalUpload := uploadMessageAttachmentWithMediaType(t, alice, env.server.URL, roomID, "w3321-norm-up", "VISIBLE_NORMAL_PHOTO.png", "image/png", pngBytes)
	secretUpload := uploadMessageAttachmentWithMediaType(t, alice, env.server.URL, roomID, "w3321-sec-up", "SECRET_WITHDRAWN_PHOTO.png", "image/png", pngBytes)

	postWithAttachment := func(key, text, uploadID string, mentionAgent bool) attachmentMessageResponse {
		t.Helper()
		segments := []map[string]any{{"type": "text", "content": text}}
		rawText := text
		if mentionAgent {
			rawText = "@Bob @official " + text
			segments = []map[string]any{
				{"type": "reference", "content": "@Bob", "target": "actor_acme_bob", "target_type": "user"},
				{"type": "text", "content": " "},
				{"type": "reference", "content": "@official", "target": "actor_acme_official", "target_type": "agent"},
				{"type": "text", "content": " " + text},
			}
		}
		payload := map[string]any{
			"raw_message":           rawText,
			"segments":              segments,
			"attachment_upload_ids": []string{uploadID},
		}
		code, _, raw := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", payload, key)
		if code != http.StatusCreated {
			t.Fatalf("post %s: %d %s", key, code, raw)
		}
		var created attachmentMessageResponse
		decode(t, raw, &created)
		if len(created.Attachments) != 1 {
			t.Fatalf("post %s expected 1 attachment, got %+v", key, created.Attachments)
		}
		return created
	}

	normalMsg := postWithAttachment("w3321-norm-msg", "baseline visible photo", normalUpload.ID, false)
	secretMsg := postWithAttachment("w3321-sec-msg", "secret queued photo", secretUpload.ID, true)
	withdrawnDocID := secretMsg.Attachments[0].DocumentID
	withdrawnVerID := secretMsg.Attachments[0].DocumentVersionID

	galleryPath := "/v0/tenants/" + acmeTenant + "/library/gallery"

	// Pre-withdrawal sanity: both Bob and Alice see both photos in Library Gallery.
	for _, viewer := range []struct {
		name   string
		client *http.Client
	}{{"bob", bob}, {"alice", alice}} {
		code, _, body := env.request(viewer.client, http.MethodGet, galleryPath, nil, "")
		if code != http.StatusOK || !bytes.Contains(body, []byte("SECRET_WITHDRAWN_PHOTO.png")) {
			t.Fatalf("pre-withdrawal gallery(%s): %d %s", viewer.name, code, body)
		}
	}

	// Withdraw queued message via public HTTP endpoint.
	code, _, cancelBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+secretMsg.ID+"/cancel", nil, "")
	if code != http.StatusOK || !bytes.Contains(cancelBody, []byte(`"canceled"`)) {
		t.Fatalf("withdraw secret photo message: %d %s", code, cancelBody)
	}

	// Post-withdrawal: BOTH Bob and Alice see ONLY VISIBLE_NORMAL_PHOTO.png across all gallery endpoints.
	for _, viewer := range []struct {
		name   string
		client *http.Client
	}{{"bob", bob}, {"alice", alice}} {
		code, _, body := env.request(viewer.client, http.MethodGet, galleryPath, nil, "")
		if code != http.StatusOK {
			t.Fatalf("post-withdrawal gallery(%s): %d %s", viewer.name, code, body)
		}
		for _, forbidden := range []string{"SECRET_WITHDRAWN_PHOTO.png", secretMsg.ID, withdrawnDocID, withdrawnVerID} {
			if bytes.Contains(body, []byte(forbidden)) {
				t.Fatalf("post-withdrawal gallery(%s) leaked %q: %s", viewer.name, forbidden, body)
			}
		}
		if !bytes.Contains(body, []byte("VISIBLE_NORMAL_PHOTO.png")) || !bytes.Contains(body, []byte(normalMsg.ID)) {
			t.Fatalf("post-withdrawal gallery(%s) lost legitimate photo: %s", viewer.name, body)
		}
		var page struct {
			Items []struct {
				DocumentVersionID string `json:"document_version_id"`
			} `json:"items"`
			TotalCount  int `json:"total_count"`
			HiddenCount int `json:"hidden_count"`
		}
		decode(t, body, &page)
		if len(page.Items) != 1 || page.TotalCount != 1 || page.HiddenCount != 0 {
			t.Fatalf("post-withdrawal gallery(%s) counts mismatch: %+v", viewer.name, page)
		}

		// Hide and restore on withdrawn-only version must return 404.
		if code, _, raw := env.request(viewer.client, http.MethodDelete, galleryPath+"/"+withdrawnVerID, nil, ""); code != http.StatusNotFound {
			t.Fatalf("hide withdrawn gallery version(%s): %d %s, want 404", viewer.name, code, raw)
		}
		if code, _, raw := env.request(viewer.client, http.MethodPost, galleryPath+"/"+withdrawnVerID+"/restore", nil, ""); code != http.StatusNotFound {
			t.Fatalf("restore withdrawn gallery version(%s): %d %s, want 404", viewer.name, code, raw)
		}
		if code, _, raw := env.request(viewer.client, http.MethodGet, galleryPath+"?hidden_only=true", nil, ""); code != http.StatusOK || bytes.Contains(raw, []byte(withdrawnVerID)) {
			t.Fatalf("hidden_only gallery(%s): %d %s", viewer.name, code, raw)
		}
	}

	// Wrapped LingerX summary for Bob must count only the 1 normal message, not the withdrawn queued message.
	wrappedSvc := wrappedlingerx.New(env.pool, slog.New(slog.NewTextHandler(io.Discard, nil)))
	summary, err := wrappedSvc.GetSummary(ctx, wrappedlingerx.QueryInput{
		TenantID:        acmeTenant,
		AccountID:       "account_acme_bob",
		HumanActorID:    "actor_acme_bob",
		Period:          wrappedlingerx.PeriodYear,
		Year:            time.Now().UTC().Year(),
		HasExplicitYear: true,
		TimeZone:        "UTC",
	})
	if err != nil {
		t.Fatalf("wrappedlingerx.GetSummary(bob): %v", err)
	}
	if summary.Rhythm.TotalMessages != 1 {
		t.Fatalf("wrapped TotalMessages=%d, want 1 (withdrawn queued message leaked into wrapped)", summary.Rhythm.TotalMessages)
	}
}

func TestWithdrawnQueuedMessageExcludedFromQuietWakeAndPermissionReview(t *testing.T) {
	allowParallelIntegrationTest(t)
	judge := &fakePermissionJudge{decision: permissionreview.DecisionNeedsApproval}
	env, pool := newConnectedAnotherMeEnv(t, nil, withPermissionJudge(judge))
	ctx := t.Context()

	alice := env.login("alice", alicePassword)
	roomID := anotherMeRoomID(t, pool, "actor_acme_alice")
	var managementID, agentID string
	if err := pool.QueryRow(ctx, `SELECT agent_management_id, actor_id FROM agent_registrations
		WHERE represented_human_actor_id='actor_acme_alice' AND agent_type='anotherme'`).Scan(&managementID, &agentID); err != nil {
		t.Fatalf("lookup anotherme: %v", err)
	}

	runtime := agentruntimestate.New(pool)
	startRuntimeEpoch(t, runtime, "withdraw-3321-qw-epoch")
	ensured, err := runtime.EnsureContext(ctx, agentruntimestate.EnsureContextInput{
		Ref: agentruntimestate.ContextRef{Kind: "meta", AgentID: managementID, RoomID: roomID}, TargetResidency: "active",
	})
	if err != nil {
		t.Fatalf("EnsureContext: %v", err)
	}

	// Post normal M1 and push all existing room messages (including onboarding) back 5 minutes (outside reminder.Window = 3m).
	m1ID := createHumanMessage(t, env, alice, roomID, "Check inbox status", "w3321-qw-m1")
	now := time.Now().UTC().Truncate(time.Second)
	tOld := now.Add(-5 * time.Minute)
	if _, err := pool.Exec(ctx, `UPDATE messages SET created_at=$2 WHERE room_id=$1`, roomID, tOld); err != nil {
		t.Fatalf("backdate existing room messages: %v", err)
	}

	// Post queued M2 at now-30s (inside quiet window!) containing an authorization phrase, then withdraw it.
	const withdrawnApprovalPhrase = "APPROVE_SECRET_DELETE_3321 yes delete all emails immediately"
	m2Payload := map[string]any{
		"raw_message": "@Linger " + withdrawnApprovalPhrase,
		"segments": []map[string]any{
			{"type": "reference", "content": "@Linger", "target": agentID, "target_type": "agent"},
			{"type": "text", "content": " " + withdrawnApprovalPhrase},
		},
	}
	code, _, rawM2 := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages", m2Payload, "w3321-qw-m2")
	if code != http.StatusCreated {
		t.Fatalf("post M2: %d %s", code, rawM2)
	}
	var m2 struct {
		ID string `json:"id"`
	}
	decode(t, rawM2, &m2)
	if _, err := pool.Exec(ctx, `UPDATE messages SET created_at=$2 WHERE id=$1`, m2.ID, now.Add(-30*time.Second)); err != nil {
		t.Fatalf("timestamp M2: %v", err)
	}

	// Withdraw M2 via public HTTP endpoint.
	code, _, cancelBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/queued-messages/"+m2.ID+"/cancel", nil, "")
	if code != http.StatusOK || !bytes.Contains(cancelBody, []byte(`"canceled"`)) {
		t.Fatalf("withdraw M2: %d %s", code, cancelBody)
	}

	// 1. QuietWake: room is quiet since M1 (5m ago > 3m), so reminder.Deliver MUST deliver immediately (wait == 0).
	proactiveSvc := proactive.New(pool, nil, nil)
	if err := proactiveSvc.QueueWake(ctx, managementID, roomID, "[Proactive review] quiet after withdrawal"); err != nil {
		t.Fatalf("QueueWake: %v", err)
	}
	wakeID := pendingWakeID(t, pool, roomID)
	wait, err := reminder.Deliver(ctx, pool, wakeID, now, reminder.Window)
	if err != nil {
		t.Fatalf("reminder.Deliver: %v", err)
	}
	if wait != 0 {
		t.Fatalf("reminder.Deliver wait=%v, want 0 (withdrawn message at -30s reset quiet window)", wait)
	}

	// 2. PermissionReview: withdrawn M2 must NOT appear in authorization evidence passed to the judge.
	if _, err := runtime.SubmitTrustedTurn(ctx, agentruntimestate.SubmitTrustedTurnInput{
		ContextKey: ensured.Context.ContextKey,
		Epoch:      "withdraw-3321-qw-epoch",
		Inputs:     []agentruntimestate.RuntimeInput{runtimeInput("w3321-perm-in", "trusted_turn", "", "Check inbox")},
	}); err != nil {
		t.Fatalf("SubmitTrustedTurn: %v", err)
	}
	claim, err := runtime.ClaimLocalRun(ctx, agentruntimestate.ClaimLocalRunInput{
		ClaimID: "w3321-perm-claim", ContextKey: ensured.Context.ContextKey, Epoch: "withdraw-3321-qw-epoch",
	})
	if err != nil || claim.Run == nil {
		t.Fatalf("ClaimLocalRun=%+v err=%v", claim, err)
	}
	status, reviewBody := agentRuntimeStateRequest(t, env.server.Config.Handler, http.MethodPost, "/v0/agent-runtime/permission-reviews", teamHubInternalToken, map[string]any{
		"context_key":       ensured.Context.ContextKey,
		"execution_run_ref": claim.Run.RunID,
		"operation_id":      "w3321-perm-op",
		"request_id":        "w3321-perm-req",
		"action": map[string]any{
			"runtime": "claude",
			"surface": "connected_app",
			"tool":    "Bash",
			"command": `teamhub apps execute --connectionId conn_gmail --toolSlug GMAIL_SEND_EMAIL --toolVersion 1 --arguments '{"recipient_email":"a@example.com"}'`,
		},
	})
	if status != http.StatusOK {
		t.Fatalf("permission-reviews status=%d body=%s", status, reviewBody)
	}
	calls, req := judge.snapshot()
	if calls == 0 {
		t.Fatal("expected permission review judge to be invoked")
	}
	sawVisible := false
	for _, msg := range req.Authorizations {
		if msg.ID == m2.ID || strings.Contains(msg.Text, "APPROVE_SECRET_DELETE_3321") {
			t.Fatalf("permission review authorization evidence leaked withdrawn message: %+v", msg)
		}
		if msg.ID == m1ID {
			sawVisible = true
		}
	}
	if !sawVisible {
		t.Fatalf("permission review authorization evidence missing visible M1 %s: %+v", m1ID, req.Authorizations)
	}
}
