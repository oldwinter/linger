package app

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

type hideReplayCardEntry struct {
	roomID       string
	agentID      string
	key          string
	actionDigest string
	status       string
	expiresAt    time.Time
	command      typedcard.DecisionCommand
	result       typedcard.CreateResult
}

type hideReplayKeyBinding struct {
	hash []byte
	card *hideReplayCardEntry
}

// fakeMeetingHideCardStore mirrors typedcard.Service lookup, creation, pending
// status/expiry validation, and SharedIdempotencyKey conflict semantics in memory.
type fakeMeetingHideCardStore struct {
	mu       sync.Mutex
	svc      *fakeAgentMeetingWorkspaceService
	now      time.Time
	cards    []*hideReplayCardEntry
	keyBinds map[string]hideReplayKeyBinding
}

func newFakeMeetingHideCardStore(svc *fakeAgentMeetingWorkspaceService) *fakeMeetingHideCardStore {
	return &fakeMeetingHideCardStore{
		svc:      svc,
		now:      time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC),
		keyBinds: map[string]hideReplayKeyBinding{},
	}
}

func (s *fakeMeetingHideCardStore) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.cards)
}

func (s *fakeMeetingHideCardStore) cardAt(idx int) *hideReplayCardEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cards[idx]
}

func (s *fakeMeetingHideCardStore) setStatus(decisionID, status string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, card := range s.cards {
		if card.result.DecisionID == decisionID {
			card.status = status
		}
	}
}

func (s *fakeMeetingHideCardStore) advanceClock(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

func (s *fakeMeetingHideCardStore) sharedKeyString(sharedKey *idempotency.Key) string {
	if sharedKey == nil || sharedKey.Key == "" || s.svc == nil {
		return ""
	}
	accountID := strings.TrimPrefix(sharedKey.Scope, "account:")
	tenantID := strings.TrimPrefix(sharedKey.Operation, "agentMeetingWorkspace:")
	return s.svc.replayKey(accountID, tenantID, sharedKey.Key)
}

func (s *fakeMeetingHideCardStore) lookupReplayLocked(
	roomID, agentID, key string,
	requestHash []byte,
	sharedKey *idempotency.Key,
) (typedcard.CreateResult, bool, error) {
	roomKey := roomID + "|" + agentID + "|" + key
	if existing, ok := s.keyBinds[roomKey]; ok {
		if !bytes.Equal(existing.hash, requestHash) {
			return typedcard.CreateResult{}, false, typedcard.ErrIdempotencyConflict
		}
		if existing.card.status != "pending" || !existing.card.expiresAt.After(s.now) {
			return typedcard.CreateResult{}, false, typedcard.ErrConflict
		}
		replay := existing.card.result
		replay.Replay = true
		return replay, true, nil
	}

	if rk := s.sharedKeyString(sharedKey); rk != "" {
		sharedHash := "tierc|" + hex.EncodeToString(requestHash)
		s.svc.mu.Lock()
		prev, exists := s.svc.replays[rk]
		s.svc.mu.Unlock()
		if exists {
			if prev.requestHash != sharedHash {
				return typedcard.CreateResult{}, false, typedcard.ErrIdempotencyConflict
			}
			var saved struct {
				DecisionID string `json:"decision_id"`
			}
			_ = json.Unmarshal(prev.body, &saved)
			for _, card := range s.cards {
				if card.result.DecisionID == saved.DecisionID {
					if card.status != "pending" || !card.expiresAt.After(s.now) {
						return typedcard.CreateResult{}, false, typedcard.ErrConflict
					}
					replay := card.result
					replay.Replay = true
					return replay, true, nil
				}
			}
			return typedcard.CreateResult{}, false, typedcard.ErrIdempotencyConflict
		}
	}
	return typedcard.CreateResult{}, false, nil
}

func (s *fakeMeetingHideCardStore) lookupReplay(
	_ context.Context,
	roomID, agentID, key string,
	requestHash []byte,
	_ *agentcredential.Principal,
	sharedKey *idempotency.Key,
) (typedcard.CreateResult, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lookupReplayLocked(roomID, agentID, key, requestHash, sharedKey)
}

func (s *fakeMeetingHideCardStore) create(
	_ context.Context,
	roomID, agentID, key string,
	requestHash []byte,
	cmd typedcard.DecisionCommand,
) (typedcard.CreateResult, error) {
	var viewJSON json.RawMessage
	var actionDigest string
	if cmd.CliActionConfirmation != nil {
		req, view, err := typedcard.ValidateCliActionDraft(*cmd.CliActionConfirmation)
		if err != nil {
			return typedcard.CreateResult{}, err
		}
		actionDigest = req.ActionDigest
		viewJSON, _ = json.Marshal(view)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if replay, found, err := s.lookupReplayLocked(roomID, agentID, key, requestHash, cmd.SharedIdempotencyKey); err != nil {
		return typedcard.CreateResult{}, err
	} else if found {
		return replay, nil
	}

	roomKey := roomID + "|" + agentID + "|" + key
	rk := s.sharedKeyString(cmd.SharedIdempotencyKey)
	sharedHash := "tierc|" + hex.EncodeToString(requestHash)

	for i := len(s.cards) - 1; i >= 0; i-- {
		card := s.cards[i]
		if card.roomID == roomID &&
			card.agentID == agentID &&
			card.actionDigest == actionDigest &&
			card.status == "pending" &&
			card.expiresAt.After(s.now) {
			s.keyBinds[roomKey] = hideReplayKeyBinding{
				hash: append([]byte(nil), requestHash...),
				card: card,
			}
			if rk != "" {
				body, _ := json.Marshal(struct {
					DecisionID string `json:"decision_id"`
				}{DecisionID: card.result.DecisionID})
				s.svc.mu.Lock()
				s.svc.replays[rk] = fakeMeetingReplay{requestHash: sharedHash, body: body}
				s.svc.mu.Unlock()
			}
			replay := card.result
			replay.Replay = true
			return replay, nil
		}
	}

	idx := len(s.cards) + 1
	exp := s.now.Add(10 * time.Minute)
	res := typedcard.CreateResult{
		DecisionID:   fmt.Sprintf("dec_mtg_hide_%d", idx),
		MessageID:    fmt.Sprintf("msg_mtg_hide_%d", idx),
		Status:       http.StatusCreated,
		ExpiresAt:    &exp,
		DecisionView: viewJSON,
	}
	entry := &hideReplayCardEntry{
		roomID:       roomID,
		agentID:      agentID,
		key:          key,
		actionDigest: actionDigest,
		status:       "pending",
		expiresAt:    exp,
		command:      cmd,
		result:       res,
	}
	s.cards = append(s.cards, entry)
	s.keyBinds[roomKey] = hideReplayKeyBinding{
		hash: append([]byte(nil), requestHash...),
		card: entry,
	}
	if rk != "" {
		body, _ := json.Marshal(struct {
			DecisionID string `json:"decision_id"`
		}{DecisionID: res.DecisionID})
		s.svc.mu.Lock()
		s.svc.replays[rk] = fakeMeetingReplay{requestHash: sharedHash, body: body}
		s.svc.mu.Unlock()
	}
	return res, nil
}

func newMeetingHideIdempotencyTestApp(
	t *testing.T,
	svc *fakeAgentMeetingWorkspaceService,
	authFn func(ctx context.Context, token, action string) (agentauth.Authorization, error),
) (*App, http.Handler, *fakeMeetingHideCardStore) {
	t.Helper()
	cardStore := newFakeMeetingHideCardStore(svc)
	reg := NewCliActionRegistry()
	reg.replayLookup = cardStore.lookupReplay

	app := &App{
		cfg: config.Config{
			CORSAllowedOrigins: []string{"https://app.example.com"},
			CookieName:         "teamhub_session",
		},
		logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		cliActions:            reg,
		agentAuth:             fakeMeetingWorkspaceAuthorizer{fn: authFn},
		agentMeetingWorkspace: svc,
		cliConfirmationRoom: func(_ context.Context, auth agentauth.Authorization) (string, error) {
			if auth.RoomID != "" {
				return auth.RoomID, nil
			}
			return "room_meta_owner", nil
		},
		cliCreateDecision: cardStore.create,
	}
	app.registerMeetingWorkspaceCliActionHandlers()
	return app, app.routes(), cardStore
}

func decodePendingConfirmation(t *testing.T, body []byte) CliPendingConfirmationResponse {
	t.Helper()
	var resp CliPendingConfirmationResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode pending confirmation: %v (body=%s)", err, string(body))
	}
	return resp
}

func assertHideAgentError(t *testing.T, code int, headers http.Header, body string, wantStatus int, wantCode, label string) {
	t.Helper()
	if code != wantStatus {
		t.Fatalf("%s: status=%d want %d body=%s", label, code, wantStatus, body)
	}
	if got := headers.Get("Cache-Control"); got != "no-store" {
		t.Fatalf("%s: Cache-Control=%q want no-store", label, got)
	}
	if !strings.Contains(body, `"`+wantCode+`"`) {
		t.Fatalf("%s: body=%s want error code %q", label, body, wantCode)
	}
}

func TestAgentMeetingHideIdempotencyReplayAfterVersionBumpAndOutOfBandHide(t *testing.T) {
	t.Parallel()

	for _, withExpectedVersion := range []bool{true, false} {
		name := "without_expected_version"
		if withExpectedVersion {
			name = "with_expected_version"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			cap1 := sampleMeetingCapture()
			svc := newFakeAgentMeetingWorkspaceService(cap1)
			app, handler, cards := newMeetingHideIdempotencyTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
				return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
			})

			state0, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
			if err != nil {
				t.Fatal(err)
			}

			payload := map[string]any{
				"capture_id":   "cap_1",
				"rationale":    "Remove test call https://dl.test/a?token=secret999",
				"operation_id": "op_hide_replay_" + name,
			}
			if withExpectedVersion {
				payload["expected_state_version"] = state0.HideStateVersion
			}
			reqBytes, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}

			// 1. Initial call creates one pending confirmation card bound to live state0.HideStateVersion.
			first := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", string(reqBytes), nil)
			if first.Code != http.StatusOK || cards.count() != 1 {
				t.Fatalf("initial hide = %d cards=%d body=%s", first.Code, cards.count(), first.Body.String())
			}
			receipt1 := decodePendingConfirmation(t, first.Body.Bytes())
			if receipt1.Status != "pending_confirmation" || receipt1.ApprovalRequestID == "" {
				t.Fatalf("unexpected initial receipt: %+v", receipt1)
			}
			cardReq := cards.cardAt(0).command.CliActionConfirmation.Request
			if cardReq.ExpectedStateVersion != state0.HideStateVersion {
				t.Fatalf("card ExpectedStateVersion=%q want %q", cardReq.ExpectedStateVersion, state0.HideStateVersion)
			}

			// 2. Concurrent memo edit advances HideStateVersion while card stays pending.
			memoW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
				`{"capture_id":"cap_1","memo_markdown":"Concurrent edit bumping version"}`, nil)
			if memoW.Code != http.StatusOK {
				t.Fatalf("concurrent memo edit = %d %s", memoW.Code, memoW.Body.String())
			}
			state1, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
			if err != nil || state1.HideStateVersion == state0.HideStateVersion {
				t.Fatalf("expected HideStateVersion to advance: state0=%s state1=%s err=%v", state0.HideStateVersion, state1.HideStateVersion, err)
			}

			// 3. Identical retry replays 200 pending_confirmation with same approval_request_id and 1 card.
			retryBump := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", string(reqBytes), nil)
			if retryBump.Code != http.StatusOK || cards.count() != 1 {
				t.Fatalf("retry after version bump = %d cards=%d body=%s", retryBump.Code, cards.count(), retryBump.Body.String())
			}
			receiptBump := decodePendingConfirmation(t, retryBump.Body.Bytes())
			if receiptBump.Status != "pending_confirmation" ||
				receiptBump.ApprovalRequestID != receipt1.ApprovalRequestID ||
				receiptBump.MessageID != receipt1.MessageID {
				t.Fatalf("replayed receipt mismatch: got=%+v want=%+v", receiptBump, receipt1)
			}

			// 4. Card TOCTOU still enforces the original frozen HideStateVersion on approval.
			execHandler, ok := app.cliActions.Lookup(cliActionCodeMeetingsHide)
			if !ok {
				t.Fatal("meetings.hide executor not registered")
			}
			if err := execHandler.CheckTOCTOU(context.Background(), cardReq); err == nil {
				t.Fatal("expected CheckTOCTOU to reject live HideStateVersion drift")
			}

			// 5. Out-of-band hide sets is_hidden=true while the confirmation card stays pending.
			svc.mu.Lock()
			svc.captures["cap_1"].isHidden = true
			svc.mu.Unlock()
			retryOOB := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", string(reqBytes), nil)
			if retryOOB.Code != http.StatusOK || cards.count() != 1 {
				t.Fatalf("retry after out-of-band hide = %d cards=%d body=%s", retryOOB.Code, cards.count(), retryOOB.Body.String())
			}
			receiptOOB := decodePendingConfirmation(t, retryOOB.Body.Bytes())
			if receiptOOB.ApprovalRequestID != receipt1.ApprovalRequestID || receiptOOB.MessageID != receipt1.MessageID {
				t.Fatalf("out-of-band hide replay mismatch: got=%+v want=%+v", receiptOOB, receipt1)
			}
		})
	}
}

func TestAgentMeetingHideIdempotencyPostApprovalAndTerminalStatusConflict(t *testing.T) {
	t.Parallel()

	for _, withExpectedVersion := range []bool{true, false} {
		name := "without_expected_version"
		if withExpectedVersion {
			name = "with_expected_version"
		}
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			cap1 := sampleMeetingCapture()
			cap2 := sampleMeetingCapture()
			cap2.captureID = "cap_2"
			cap2.memo.CaptureSessionID = "cap_2"
			svc := newFakeAgentMeetingWorkspaceService(cap1, cap2)
			app, handler, cards := newMeetingHideIdempotencyTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
				return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
			})

			state0, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
			if err != nil {
				t.Fatal(err)
			}
			opID := "op_hide_approved_" + name
			payload := map[string]any{
				"capture_id":   "cap_1",
				"rationale":    "Remove duplicate call",
				"operation_id": opID,
			}
			if withExpectedVersion {
				payload["expected_state_version"] = state0.HideStateVersion
			}
			reqBytes, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}

			first := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", string(reqBytes), nil)
			if first.Code != http.StatusOK || cards.count() != 1 {
				t.Fatalf("initial hide = %d cards=%d body=%s", first.Code, cards.count(), first.Body.String())
			}
			receipt1 := decodePendingConfirmation(t, first.Body.Bytes())

			// Sponsor approves and executor hides the meeting, moving decision status to succeeded.
			execHandler, ok := app.cliActions.Lookup(cliActionCodeMeetingsHide)
			if !ok {
				t.Fatal("meetings.hide executor not registered")
			}
			res, err := execHandler.Execute(context.Background(), typedcard.ClaimedDecision{
				ID:       receipt1.ApprovalRequestID,
				TenantID: "tenant_1",
			}, cards.cardAt(0).command.CliActionConfirmation.Request)
			if err != nil || res.Status != "succeeded" {
				t.Fatalf("executeMeetingHide = (%+v, %v)", res, err)
			}
			cards.setStatus(receipt1.ApprovalRequestID, "succeeded")

			// Identical retry hits typedcard replay check before live state.IsHidden and returns
			// 409 conflict ("Confirmation request is no longer pending"), NOT version_conflict.
			retryApproved := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", string(reqBytes), nil)
			assertHideAgentError(t, retryApproved.Code, retryApproved.Header(), retryApproved.Body.String(), http.StatusConflict, "conflict", "identical retry after approval")
			if strings.Contains(retryApproved.Body.String(), `"version_conflict"`) || cards.count() != 1 {
				t.Fatalf("expected conflict (not version_conflict) with 1 card; cards=%d body=%s", cards.count(), retryApproved.Body.String())
			}

			// Mismatched payload on the same operation_id after approval returns 409 idempotency_conflict.
			mismatchDiffCapture := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
				`{"capture_id":"cap_2","rationale":"Remove duplicate call","operation_id":"`+opID+`"}`, nil)
			assertHideAgentError(t, mismatchDiffCapture.Code, mismatchDiffCapture.Header(), mismatchDiffCapture.Body.String(), http.StatusConflict, "idempotency_conflict", "different capture after approval")

			mismatchDiffRationale := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
				`{"capture_id":"cap_1","rationale":"Changed reason","operation_id":"`+opID+`"}`, nil)
			assertHideAgentError(t, mismatchDiffRationale.Code, mismatchDiffRationale.Header(), mismatchDiffRationale.Body.String(), http.StatusConflict, "idempotency_conflict", "different rationale after approval")
		})
	}

	t.Run("denied_and_expired_after_version_bump_return_conflict_not_version_conflict", func(t *testing.T) {
		t.Parallel()

		svc := newFakeAgentMeetingWorkspaceService(sampleMeetingCapture())
		_, handler, cards := newMeetingHideIdempotencyTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
			return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
		})
		state0, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
		if err != nil {
			t.Fatal(err)
		}

		deniedBody := `{"capture_id":"cap_1","expected_state_version":"` + state0.HideStateVersion + `","operation_id":"op_denied_1"}`
		w1 := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", deniedBody, nil)
		if w1.Code != http.StatusOK || cards.count() != 1 {
			t.Fatalf("create denied card = %d cards=%d body=%s", w1.Code, cards.count(), w1.Body.String())
		}
		r1 := decodePendingConfirmation(t, w1.Body.Bytes())
		cards.setStatus(r1.ApprovalRequestID, "denied")

		// Advance HideStateVersion so live version no longer matches state0.
		svc.mu.Lock()
		svc.captures["cap_1"].memo.Version++
		svc.mu.Unlock()

		deniedRetry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", deniedBody, nil)
		assertHideAgentError(t, deniedRetry.Code, deniedRetry.Header(), deniedRetry.Body.String(), http.StatusConflict, "conflict", "denied replay after version bump")

		// Fresh key creates card 2 on the new live version; expiring it returns 409 conflict even after another version bump.
		state1, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
		if err != nil {
			t.Fatal(err)
		}
		expBody := `{"capture_id":"cap_1","expected_state_version":"` + state1.HideStateVersion + `","operation_id":"op_expired_1"}`
		w2 := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", expBody, nil)
		if w2.Code != http.StatusOK || cards.count() != 2 {
			t.Fatalf("create expiring card = %d cards=%d body=%s", w2.Code, cards.count(), w2.Body.String())
		}
		cards.advanceClock(15 * time.Minute)
		svc.mu.Lock()
		svc.captures["cap_1"].memo.Version++
		svc.mu.Unlock()

		expiredRetry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", expBody, nil)
		assertHideAgentError(t, expiredRetry.Code, expiredRetry.Header(), expiredRetry.Body.String(), http.StatusConflict, "conflict", "expired replay after version bump")
	})
}

func TestAgentMeetingHideIdempotencyPayloadMismatchAndCrossTierConflictAfterDrift(t *testing.T) {
	t.Parallel()

	cap1 := sampleMeetingCapture()
	cap2 := sampleMeetingCapture()
	cap2.captureID = "cap_2"
	cap2.memo.CaptureSessionID = "cap_2"
	svc := newFakeAgentMeetingWorkspaceService(cap1, cap2)
	_, handler, cards := newMeetingHideIdempotencyTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	})

	state0, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
	if err != nil {
		t.Fatal(err)
	}
	createW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","expected_state_version":"`+state0.HideStateVersion+`","rationale":"Hide https://dl.test/a?token=alpha","operation_id":"op_mismatch_1"}`, nil)
	if createW.Code != http.StatusOK || cards.count() != 1 {
		t.Fatalf("initial hide = %d cards=%d body=%s", createW.Code, cards.count(), createW.Body.String())
	}

	// Advance cap_1 HideStateVersion and hide cap_2 out-of-band.
	svc.mu.Lock()
	svc.captures["cap_1"].memo.Version++
	svc.captures["cap_2"].isHidden = true
	svc.mu.Unlock()
	state1, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
	if err != nil {
		t.Fatal(err)
	}

	mismatchCases := []struct {
		name string
		body string
	}{
		{
			name: "different_capture_already_hidden",
			body: `{"capture_id":"cap_2","rationale":"Hide https://dl.test/a?token=alpha","operation_id":"op_mismatch_1"}`,
		},
		{
			name: "different_expected_state_version",
			body: `{"capture_id":"cap_1","expected_state_version":"` + state1.HideStateVersion + `","rationale":"Hide https://dl.test/a?token=alpha","operation_id":"op_mismatch_1"}`,
		},
		{
			name: "omitted_expected_state_version",
			body: `{"capture_id":"cap_1","rationale":"Hide https://dl.test/a?token=alpha","operation_id":"op_mismatch_1"}`,
		},
		{
			name: "different_redacted_secret_rationale",
			body: `{"capture_id":"cap_1","expected_state_version":"` + state0.HideStateVersion + `","rationale":"Hide https://dl.test/a?token=beta","operation_id":"op_mismatch_1"}`,
		},
		{
			name: "omitted_rationale",
			body: `{"capture_id":"cap_1","expected_state_version":"` + state0.HideStateVersion + `","operation_id":"op_mismatch_1"}`,
		},
	}
	for _, tc := range mismatchCases {
		resp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", tc.body, nil)
		assertHideAgentError(t, resp.Code, resp.Header(), resp.Body.String(), http.StatusConflict, "idempotency_conflict", tc.name)
	}
	if cards.count() != 1 {
		t.Fatalf("mismatched retries must not create cards: count=%d", cards.count())
	}

	// Cross-tier Tier B -> Tier C conflict even when capture is already hidden and expected_state_version is stale.
	memoW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"Tier B write","operation_id":"op_cross_tier_1"}`, nil)
	if memoW.Code != http.StatusOK {
		t.Fatalf("tier B memo write = %d %s", memoW.Code, memoW.Body.String())
	}
	svc.mu.Lock()
	svc.captures["cap_1"].isHidden = true
	svc.mu.Unlock()
	crossW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","expected_state_version":"`+state0.HideStateVersion+`","operation_id":"op_cross_tier_1"}`, nil)
	assertHideAgentError(t, crossW.Code, crossW.Header(), crossW.Body.String(), http.StatusConflict, "idempotency_conflict", "cross-tier reuse on hidden capture")
}

func TestAgentMeetingHideFreshOperationIdDryRunAndCrossActorIsolation(t *testing.T) {
	t.Parallel()

	cap1 := sampleMeetingCapture()
	capOther := sampleMeetingCapture()
	capOther.captureID = "cap_other_owner"
	capOther.tenantID = "tenant_2"
	capOther.ownerActorID = "actor_human_2"
	capOther.memo.CaptureSessionID = "cap_other_owner"

	authActor1 := makeMeetingWorkspaceAuth("anotherme", "", "", false)
	authActor2 := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			CredentialID:             "cred_2",
			TenantID:                 "tenant_2",
			AgentID:                  "agent_am_2",
			AgentActorID:             "actor_agent_2",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_human_2",
			UserArtifactOwnerActorID: "actor_human_2",
		},
		RoomID:                     "room_meta_2",
		SponsorAccountID:           "account_human_2",
		UserArtifactOwnerAccountID: "account_human_2",
	}

	svc := newFakeAgentMeetingWorkspaceService(cap1, capOther)
	_, handler, cards := newMeetingHideIdempotencyTestApp(t, svc, func(_ context.Context, token, _ string) (agentauth.Authorization, error) {
		switch token {
		case "th_agent_actor_1":
			return authActor1, nil
		case "th_agent_actor_2":
			return authActor2, nil
		case "th_agent_general":
			return makeMeetingWorkspaceAuth("general", "", "", false), agentauth.ErrForbidden
		default:
			return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
		}
	})

	state0, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
	if err != nil {
		t.Fatal(err)
	}
	staleVersion := meetingworkspace.HideStateVersion("cap_1", false, 99, 0)

	// 1. Fresh operation_id with stale expected_state_version returns 409 version_conflict without poisoning operation_id.
	staleFresh := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1","expected_state_version":"`+staleVersion+`","operation_id":"op_fresh_recover"}`, nil)
	assertHideAgentError(t, staleFresh.Code, staleFresh.Header(), staleFresh.Body.String(), http.StatusConflict, "version_conflict", "stale fresh op")
	if cards.count() != 0 {
		t.Fatalf("stale fresh op created card: count=%d", cards.count())
	}

	// 2. dry_run: true reflects live version_conflict and does not consume fresh operation_id.
	dryStale := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1","expected_state_version":"`+staleVersion+`","operation_id":"op_fresh_recover","dry_run":true}`, nil)
	assertHideAgentError(t, dryStale.Code, dryStale.Header(), dryStale.Body.String(), http.StatusConflict, "version_conflict", "dry_run stale version")

	dryOK := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1","expected_state_version":"`+state0.HideStateVersion+`","operation_id":"op_fresh_recover","dry_run":true}`, nil)
	if dryOK.Code != http.StatusOK || !strings.Contains(dryOK.Body.String(), `"dry_run":true`) || !strings.Contains(dryOK.Body.String(), `"affected_count":1`) || cards.count() != 0 {
		t.Fatalf("dry_run visible = %d cards=%d body=%s", dryOK.Code, cards.count(), dryOK.Body.String())
	}

	// 3. Retrying live with the same op_fresh_recover and current version succeeds (neither failed stale write nor dry_run consumed it).
	liveOK := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1","expected_state_version":"`+state0.HideStateVersion+`","operation_id":"op_fresh_recover"}`, nil)
	if liveOK.Code != http.StatusOK || cards.count() != 1 {
		t.Fatalf("live op_fresh_recover = %d cards=%d body=%s", liveOK.Code, cards.count(), liveOK.Body.String())
	}
	rActor1 := decodePendingConfirmation(t, liveOK.Body.Bytes())

	// 4. Cross-actor / unauthorized / non-existent capture isolation:
	// (a) Unauthorized general agent cannot replay op_fresh_recover.
	unauthW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_general",
		`{"capture_id":"cap_1","expected_state_version":"`+state0.HideStateVersion+`","operation_id":"op_fresh_recover"}`, nil)
	assertHideAgentError(t, unauthW.Code, unauthW.Header(), unauthW.Body.String(), http.StatusForbidden, "operation_forbidden", "unauthorized replay")

	// (b) Actor 2 calling with Actor 1's capture_id + operation_id fails 404 before idempotency lookup.
	crossCapW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_2",
		`{"capture_id":"cap_1","expected_state_version":"`+state0.HideStateVersion+`","operation_id":"op_fresh_recover"}`, nil)
	assertHideAgentError(t, crossCapW.Code, crossCapW.Header(), crossCapW.Body.String(), http.StatusNotFound, "not_found", "cross-actor foreign capture")

	// (c) Actor 1 calling with non-existent capture + existing op_fresh_recover fails 404 before idempotency lookup.
	missingCapW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_does_not_exist","operation_id":"op_fresh_recover"}`, nil)
	assertHideAgentError(t, missingCapW.Code, missingCapW.Header(), missingCapW.Body.String(), http.StatusNotFound, "not_found", "missing capture with existing op")

	// (d) Actor 2 reusing the same operation_id string on Actor 2's own capture creates a separate card, never replaying Actor 1's receipt.
	actor2OwnW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_2",
		`{"capture_id":"cap_other_owner","operation_id":"op_fresh_recover"}`, nil)
	if actor2OwnW.Code != http.StatusOK || cards.count() != 2 {
		t.Fatalf("actor2 own hide = %d cards=%d body=%s", actor2OwnW.Code, cards.count(), actor2OwnW.Body.String())
	}
	rActor2 := decodePendingConfirmation(t, actor2OwnW.Body.Bytes())
	if rActor2.ApprovalRequestID == rActor1.ApprovalRequestID {
		t.Fatalf("actor 2 unexpectedly replayed actor 1 decision %q", rActor1.ApprovalRequestID)
	}

	// 5. After cap_1 is hidden, dry_run reflects affected_count=0 even with op_fresh_recover,
	//    while a brand-new operation_id (or omitted operation_id) fails with 409 version_conflict.
	svc.mu.Lock()
	svc.captures["cap_1"].isHidden = true
	svc.mu.Unlock()
	dryHidden := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1","operation_id":"op_fresh_recover","dry_run":true}`, nil)
	if dryHidden.Code != http.StatusOK || !strings.Contains(dryHidden.Body.String(), `"affected_count":0`) || cards.count() != 2 {
		t.Fatalf("dry_run hidden = %d cards=%d body=%s", dryHidden.Code, cards.count(), dryHidden.Body.String())
	}
	freshHidden := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1","operation_id":"op_brand_new_hidden"}`, nil)
	assertHideAgentError(t, freshHidden.Code, freshHidden.Header(), freshHidden.Body.String(), http.StatusConflict, "version_conflict", "fresh op on hidden capture")
	omittedHidden := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_actor_1",
		`{"capture_id":"cap_1"}`, nil)
	assertHideAgentError(t, omittedHidden.Code, omittedHidden.Header(), omittedHidden.Body.String(), http.StatusConflict, "version_conflict", "omitted op on hidden capture")
	if cards.count() != 2 {
		t.Fatalf("hidden fresh/omitted calls must not create cards: count=%d", cards.count())
	}
}

func TestAgentMeetingHideConcurrentIdenticalRetriesRace(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingWorkspaceService(sampleMeetingCapture())
	_, handler, cards := newMeetingHideIdempotencyTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	})
	state0, err := svc.InspectCaptureState(context.Background(), "tenant_1", "actor_human_1", "cap_1")
	if err != nil {
		t.Fatal(err)
	}
	body := `{"capture_id":"cap_1","expected_state_version":"` + state0.HideStateVersion + `","rationale":"Concurrent hide","operation_id":"op_hide_concurrent_1"}`

	runBurst := func(workers int) []CliPendingConfirmationResponse {
		t.Helper()
		start := make(chan struct{})
		results := make([]CliPendingConfirmationResponse, workers)
		errs := make([]string, workers)
		var wg sync.WaitGroup
		for i := range workers {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				w := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", body, nil)
				if w.Code != http.StatusOK {
					errs[idx] = fmt.Sprintf("worker %d status=%d body=%s", idx, w.Code, w.Body.String())
					return
				}
				var r CliPendingConfirmationResponse
				if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
					errs[idx] = fmt.Sprintf("worker %d decode err=%v body=%s", idx, err, w.Body.String())
					return
				}
				results[idx] = r
			}(i)
		}
		close(start)
		wg.Wait()
		for _, e := range errs {
			if e != "" {
				t.Fatal(e)
			}
		}
		return results
	}

	// Wave 1: 16 concurrent identical initial requests create exactly 1 confirmation card.
	wave1 := runBurst(16)
	wantID := wave1[0].ApprovalRequestID
	wantMsg := wave1[0].MessageID
	if wantID == "" || cards.count() != 1 {
		t.Fatalf("wave1 want non-empty ID and 1 card, got id=%q cards=%d", wantID, cards.count())
	}
	for i, r := range wave1 {
		if r.Status != "pending_confirmation" || r.ApprovalRequestID != wantID || r.MessageID != wantMsg {
			t.Fatalf("wave1[%d]=%+v want id=%q msg=%q", i, r, wantID, wantMsg)
		}
	}

	// Wave 2: bump HideStateVersion and fire 16 more concurrent identical retries -> all replay the same card.
	svc.mu.Lock()
	svc.captures["cap_1"].memo.Version++
	svc.mu.Unlock()
	wave2 := runBurst(16)
	if cards.count() != 1 {
		t.Fatalf("wave2 created duplicate card: count=%d", cards.count())
	}
	for i, r := range wave2 {
		if r.Status != "pending_confirmation" || r.ApprovalRequestID != wantID || r.MessageID != wantMsg {
			t.Fatalf("wave2[%d]=%+v want id=%q msg=%q", i, r, wantID, wantMsg)
		}
	}
}
