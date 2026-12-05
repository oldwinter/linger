package testutil

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// HandoffServerState tracks simulated #01 Pocket Handoff endpoints on FakeServer:
// PUT/DELETE /v0/me/phone/live-activity-grant and POST /v0/tenants/{tenantId}/quick-ask.
type HandoffServerState struct {
	LiveActivityGrants              map[string]api.PhoneLiveActivityGrantRequest
	RecordedGrantPuts               []api.PhoneLiveActivityGrantRequest
	RecordedGrantDeletes            []string
	FailLiveActivityStatus          int
	QuickAskMode                    string // "answered" (default) | "queued"
	QuickAskRoomID                  string
	QuickAskReplyText               string
	QuickAskReplyWAV                []byte
	QuickAskFriendlyQueued          string
	FailQuickAskStatus              int
	NextQuickAskSeq                 int
	RecordedQuickAskRequests        []api.TenantQuickAskRequest
	RecordedQuickAskIdempotencyKeys []string
}

func defaultHandoffState() *HandoffServerState {
	return &HandoffServerState{
		LiveActivityGrants: map[string]api.PhoneLiveActivityGrantRequest{},
		QuickAskMode:       api.QuickAskStatusAnswered,
		QuickAskRoomID:     "room_general",
		QuickAskReplyText:  "CI checks passed on main and two approvals are ready for review.",
		QuickAskReplyWAV:   makeTestToneWAV(8000, 120, 587.33),
	}
}

func (f *FakeServer) ensureHandoffStateLocked() *HandoffServerState {
	if f.handoffState == nil {
		f.handoffState = defaultHandoffState()
	}
	return f.handoffState
}

// ConfigureHandoff mutates FakeServer's #01 Pocket Handoff state safely.
func (f *FakeServer) ConfigureHandoff(fn func(st *HandoffServerState)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	st := f.ensureHandoffStateLocked()
	fn(st)
}

// SnapshotQuickAskRequests returns a thread-safe copy of recorded POST /quick-ask requests.
func (f *FakeServer) SnapshotQuickAskRequests() []api.TenantQuickAskRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.handoffState == nil {
		return nil
	}
	return append([]api.TenantQuickAskRequest(nil), f.handoffState.RecordedQuickAskRequests...)
}

// SnapshotQuickAskIdempotencyKeys returns a thread-safe copy of recorded Idempotency-Key headers on POST /quick-ask.
func (f *FakeServer) SnapshotQuickAskIdempotencyKeys() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.handoffState == nil {
		return nil
	}
	return append([]string(nil), f.handoffState.RecordedQuickAskIdempotencyKeys...)
}

// SnapshotLiveActivityGrants returns a thread-safe copy of active Live Activity grants on FakeServer.
func (f *FakeServer) SnapshotLiveActivityGrants() map[string]api.PhoneLiveActivityGrantRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := map[string]api.PhoneLiveActivityGrantRequest{}
	if f.handoffState == nil {
		return out
	}
	for k, v := range f.handoffState.LiveActivityGrants {
		out[k] = v
	}
	return out
}

// SnapshotDecisionRequest returns a thread-safe copy of the recorded decision request for decisionID.
func (f *FakeServer) SnapshotDecisionRequest(decisionID string) api.DecisionRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.LastDecisionReq[decisionID]
}

func (f *FakeServer) serveHandoffRoute(w http.ResponseWriter, r *http.Request) bool {
	path := r.URL.Path

	if path == "/v0/me/phone/live-activity-grant" {
		switch r.Method {
		case http.MethodPut:
			f.handlePutLiveActivityGrant(w, r)
			return true
		case http.MethodDelete:
			f.handleDeleteLiveActivityGrant(w, r)
			return true
		}
	}

	if r.Method == http.MethodPost && strings.HasPrefix(path, "/v0/tenants/") && strings.HasSuffix(path, "/quick-ask") {
		tenantID := extractMiddleSegment(path, "/v0/tenants/", "/quick-ask")
		if tenantID != "" {
			f.handleSubmitQuickAsk(w, r, tenantID)
			return true
		}
	}

	return false
}

func (f *FakeServer) handlePutLiveActivityGrant(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	st := f.ensureHandoffStateLocked()
	failCode := st.FailLiveActivityStatus
	f.mu.Unlock()
	if failCode > 0 {
		writeJSONError(w, failCode, "MOBILE_NOT_AVAILABLE", "simulated live activity grant error")
		return
	}

	var req api.PhoneLiveActivityGrantRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid live activity grant payload")
		return
	}
	req.TokenKind = strings.TrimSpace(req.TokenKind)
	req.Grant = strings.TrimSpace(req.Grant)
	if (req.TokenKind != api.LiveActivityTokenKindPushToStart && req.TokenKind != api.LiveActivityTokenKindActivityUpdate) || req.Grant == "" {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "token_kind and grant are required")
		return
	}

	f.mu.Lock()
	st = f.ensureHandoffStateLocked()
	st.LiveActivityGrants[req.TokenKind] = req
	st.RecordedGrantPuts = append(st.RecordedGrantPuts, req)
	f.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (f *FakeServer) handleDeleteLiveActivityGrant(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	st := f.ensureHandoffStateLocked()
	failCode := st.FailLiveActivityStatus
	f.mu.Unlock()
	if failCode > 0 {
		writeJSONError(w, failCode, "MOBILE_NOT_AVAILABLE", "simulated live activity grant error")
		return
	}

	kind := strings.TrimSpace(r.URL.Query().Get("token_kind"))
	if kind != "" && kind != api.LiveActivityTokenKindPushToStart && kind != api.LiveActivityTokenKindActivityUpdate {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "invalid token_kind query parameter")
		return
	}

	f.mu.Lock()
	st = f.ensureHandoffStateLocked()
	if kind == "" {
		st.LiveActivityGrants = map[string]api.PhoneLiveActivityGrantRequest{}
	} else {
		delete(st.LiveActivityGrants, kind)
	}
	st.RecordedGrantDeletes = append(st.RecordedGrantDeletes, kind)
	f.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (f *FakeServer) handleSubmitQuickAsk(w http.ResponseWriter, r *http.Request, tenantID string) {
	f.mu.Lock()
	st := f.ensureHandoffStateLocked()
	failCode := st.FailQuickAskStatus
	expectedTenant := f.TenantID
	f.mu.Unlock()

	if expectedTenant != "" && tenantID != expectedTenant {
		writeJSONError(w, http.StatusNotFound, "NOT_FOUND", "tenant not found")
		return
	}
	if failCode > 0 {
		writeJSONError(w, failCode, "SERVICE_UNAVAILABLE", "simulated desktop host asleep")
		return
	}

	var req api.TenantQuickAskRequest
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || strings.TrimSpace(req.Utterance) == "" {
		writeJSONError(w, http.StatusBadRequest, "INVALID_REQUEST", "utterance is required")
		return
	}

	f.mu.Lock()
	st = f.ensureHandoffStateLocked()
	st.NextQuickAskSeq++
	seq := st.NextQuickAskSeq
	st.RecordedQuickAskRequests = append(st.RecordedQuickAskRequests, req)
	st.RecordedQuickAskIdempotencyKeys = append(st.RecordedQuickAskIdempotencyKeys, strings.TrimSpace(r.Header.Get("Idempotency-Key")))
	mode := st.QuickAskMode
	roomID := st.QuickAskRoomID
	if roomID == "" {
		roomID = "room_general"
	}
	replyText := st.QuickAskReplyText
	replyWAV := append([]byte(nil), st.QuickAskReplyWAV...)
	friendlyQueued := st.QuickAskFriendlyQueued
	f.mu.Unlock()

	resp := api.TenantQuickAskResponse{
		Status:    api.QuickAskStatusAnswered,
		RoomID:    roomID,
		MessageID: fmt.Sprintf("msg_qa_%d", seq),
		RunID:     fmt.Sprintf("run_qa_%d", seq),
	}
	if mode == api.QuickAskStatusQueued {
		resp.Status = api.QuickAskStatusQueued
		resp.FriendlyStatusMessage = friendlyQueued
	} else {
		resp.ReplyText = replyText
		if req.IncludeAudio && len(replyWAV) > 0 {
			resp.ReplyAudioBase64 = base64.StdEncoding.EncodeToString(replyWAV)
			resp.ContentType = api.BriefingAudioFormatWAV
		}
	}
	writeJSON(w, http.StatusOK, resp)
}
