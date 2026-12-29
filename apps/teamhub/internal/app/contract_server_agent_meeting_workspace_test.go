package app

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type fakeMeetingCapture struct {
	tenantID     string
	ownerActorID string
	captureID    string
	roomName     string
	status       string
	isHidden     bool
	memo         meetingworkspace.Memo
	segments     []meetingworkspace.StoredSegment
	original     []meetingworkspace.StoredSegment
	revVersion   int
	revUpdatedAt *time.Time
	hasEdits     bool
	speakers     map[string]meetingworkspace.SpeakerBinding
	selfProfile  *meetingworkspace.SelfSpeakerProfile
}

type fakeMeetingReplay struct {
	requestHash string
	body        []byte
}

type fakeAgentMeetingWorkspaceService struct {
	mu           sync.Mutex
	captures     map[string]*fakeMeetingCapture
	replays      map[string]fakeMeetingReplay
	now          time.Time
	putMemoCalls int
	editCalls    int
	spkSetCalls  int
	spkDelCalls  int
	hideCalls    int
}

func newFakeAgentMeetingWorkspaceService(caps ...*fakeMeetingCapture) *fakeAgentMeetingWorkspaceService {
	m := make(map[string]*fakeMeetingCapture, len(caps))
	for _, cap := range caps {
		if cap.speakers == nil {
			cap.speakers = map[string]meetingworkspace.SpeakerBinding{}
		}
		m[cap.captureID] = cap
	}
	return &fakeAgentMeetingWorkspaceService{
		captures: m,
		replays:  map[string]fakeMeetingReplay{},
		now:      time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC),
	}
}

func (f *fakeAgentMeetingWorkspaceService) ownedLocked(tenantID, ownerActorID, captureID string) (*fakeMeetingCapture, error) {
	c, ok := f.captures[captureID]
	if !ok || c.tenantID != tenantID || c.ownerActorID != ownerActorID {
		return nil, meetingworkspace.ErrNotFound
	}
	return c, nil
}

func (f *fakeAgentMeetingWorkspaceService) replayKey(ownerAccountID, tenantID, opID string) string {
	return ownerAccountID + "|" + tenantID + "|" + opID
}

func (f *fakeAgentMeetingWorkspaceService) hashPayload(v any) string {
	raw, _ := json.Marshal(v)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func (f *fakeAgentMeetingWorkspaceService) buildWorkspaceLocked(c *fakeMeetingCapture) meetingworkspace.TranscriptWorkspace {
	segs := make([]meetingworkspace.ResolvedSegment, 0, len(c.segments))
	counts := map[string]int{}
	for _, seg := range c.segments {
		rs := meetingworkspace.ResolvedSegment{StoredSegment: seg}
		if seg.SpeakerID != "" {
			counts[seg.SpeakerID]++
			if b, ok := c.speakers[seg.SpeakerID]; ok {
				rs.SpeakerName = b.DisplayName
				rs.SpeakerIsSelf = b.IsSelf
				rs.WikiContactID = b.WikiContactID
				rs.ContactDocumentID = b.ContactDocumentID
			}
		}
		segs = append(segs, rs)
	}
	speakers := make([]meetingworkspace.SpeakerBinding, 0, len(c.speakers))
	for _, b := range c.speakers {
		cp := b
		cp.SegmentCount = counts[b.SpeakerID]
		speakers = append(speakers, cp)
	}
	return meetingworkspace.TranscriptWorkspace{
		CaptureSessionID:   c.captureID,
		RevisionVersion:    c.revVersion,
		UpdatedAt:          c.revUpdatedAt,
		BaseOffsetMS:       0,
		HasEdits:           c.hasEdits,
		Segments:           segs,
		OriginalSegments:   append([]meetingworkspace.StoredSegment(nil), c.original...),
		Speakers:           speakers,
		SelfSpeakerProfile: c.selfProfile,
		RenderedMarkdown:   "rendered transcript",
		OriginalMarkdown:   "original transcript",
	}
}

func (f *fakeAgentMeetingWorkspaceService) GetMemo(_ context.Context, tenantID, ownerActorID, captureID string) (meetingworkspace.Memo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, err := f.ownedLocked(tenantID, ownerActorID, captureID)
	if err != nil {
		return meetingworkspace.Memo{}, err
	}
	return c.memo, nil
}

func (f *fakeAgentMeetingWorkspaceService) PutMemoAgent(_ context.Context, input meetingworkspace.PutMemoAgentInput) (meetingworkspace.Memo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var rk, rh string
	if input.OperationID != "" {
		rk = f.replayKey(input.OwnerAccountID, input.TenantID, input.OperationID)
		rh = f.hashPayload(struct {
			A, T, O, C, M, E string
		}{"memo_set", input.TenantID, input.OwnerActorID, input.CaptureID, input.MemoMarkdown, input.ExpectedStateVersion})
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.Memo{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.Memo
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	c, err := f.ownedLocked(input.TenantID, input.OwnerActorID, input.CaptureID)
	if err != nil {
		return meetingworkspace.Memo{}, err
	}
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != meetingworkspace.MemoStateVersion(c.memo) {
		return meetingworkspace.Memo{}, meetingworkspace.ErrMemoConflict
	}
	f.putMemoCalls++
	f.now = f.now.Add(time.Second)
	ts := f.now
	c.memo = meetingworkspace.Memo{
		CaptureSessionID: c.captureID,
		MemoMarkdown:     input.MemoMarkdown,
		Version:          c.memo.Version + 1,
		UpdatedAt:        &ts,
	}
	if input.OperationID != "" {
		body, _ := json.Marshal(c.memo)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return c.memo, nil
}

func (f *fakeAgentMeetingWorkspaceService) GetTranscript(_ context.Context, tenantID, ownerActorID, captureID string) (meetingworkspace.TranscriptWorkspace, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, err := f.ownedLocked(tenantID, ownerActorID, captureID)
	if err != nil {
		return meetingworkspace.TranscriptWorkspace{}, err
	}
	return f.buildWorkspaceLocked(c), nil
}

func (f *fakeAgentMeetingWorkspaceService) ApplyTranscriptEditAgent(_ context.Context, input meetingworkspace.ApplyTranscriptEditAgentInput) (meetingworkspace.TranscriptWorkspace, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var rk, rh string
	if input.OperationID != "" {
		rk = f.replayKey(input.OwnerAccountID, input.TenantID, input.OperationID)
		rh = f.hashPayload(struct {
			A, T, O, C, E string
			Edit          meetingworkspace.TranscriptEditInput
		}{"transcript_edit", input.TenantID, input.OwnerActorID, input.CaptureID, input.ExpectedStateVersion, input.Edit})
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.TranscriptWorkspace{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.TranscriptWorkspace
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	c, err := f.ownedLocked(input.TenantID, input.OwnerActorID, input.CaptureID)
	if err != nil {
		return meetingworkspace.TranscriptWorkspace{}, err
	}
	liveToken := meetingworkspace.TranscriptStateVersion(f.buildWorkspaceLocked(c))
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != liveToken {
		return meetingworkspace.TranscriptWorkspace{}, meetingworkspace.ErrTranscriptConflict
	}
	nextSegs, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(c.segments, c.original, input.Edit)
	if err != nil {
		return meetingworkspace.TranscriptWorkspace{}, err
	}
	f.editCalls++
	f.now = f.now.Add(time.Second)
	ts := f.now
	c.segments = nextSegs
	c.hasEdits = hasEdits
	c.revVersion++
	c.revUpdatedAt = &ts
	ws := f.buildWorkspaceLocked(c)
	if input.OperationID != "" {
		body, _ := json.Marshal(ws)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return ws, nil
}

func (f *fakeAgentMeetingWorkspaceService) UpsertSpeakerAgent(_ context.Context, input meetingworkspace.UpsertSpeakerAgentInput) (meetingworkspace.UpsertSpeakerAgentResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var rk, rh string
	if input.OperationID != "" {
		rk = f.replayKey(input.OwnerAccountID, input.TenantID, input.OperationID)
		rh = f.hashPayload(struct {
			A, T, O, C, E string
			Spk           meetingworkspace.UpsertSpeakerInput
		}{"speaker_set", input.TenantID, input.OwnerActorID, input.CaptureID, input.ExpectedStateVersion, input.Speaker})
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return meetingworkspace.UpsertSpeakerAgentResult{}, meetingworkspace.ErrIdempotencyConflict
			}
			var saved meetingworkspace.UpsertSpeakerAgentResult
			_ = json.Unmarshal(prev.body, &saved)
			return saved, nil
		}
	}
	c, err := f.ownedLocked(input.TenantID, input.OwnerActorID, input.CaptureID)
	if err != nil {
		return meetingworkspace.UpsertSpeakerAgentResult{}, err
	}
	var existing *meetingworkspace.SpeakerBinding
	if b, ok := c.speakers[input.Speaker.SpeakerID]; ok {
		cp := b
		existing = &cp
	}
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != meetingworkspace.SpeakerStateVersion(input.Speaker.SpeakerID, existing) {
		return meetingworkspace.UpsertSpeakerAgentResult{}, meetingworkspace.ErrVersionConflict
	}
	f.spkSetCalls++
	f.now = f.now.Add(time.Second)
	ts := f.now
	if input.Speaker.IsSelf {
		for k, v := range c.speakers {
			if k != input.Speaker.SpeakerID {
				v.IsSelf = false
				c.speakers[k] = v
			}
		}
	}
	binding := meetingworkspace.SpeakerBinding{
		SpeakerID:         input.Speaker.SpeakerID,
		FallbackLabel:     "Speaker",
		DisplayName:       input.Speaker.DisplayName,
		WikiContactID:     input.Speaker.WikiContactID,
		ContactDocumentID: input.Speaker.ContactDocumentID,
		IsSelf:            input.Speaker.IsSelf,
		UpdatedAt:         &ts,
	}
	c.speakers[input.Speaker.SpeakerID] = binding
	saveSelf := input.Speaker.IsSelf
	if input.Speaker.SaveAsSelfProfile != nil {
		saveSelf = *input.Speaker.SaveAsSelfProfile && input.Speaker.IsSelf
	}
	var selfProf *meetingworkspace.SelfSpeakerProfile
	if saveSelf {
		selfProf = &meetingworkspace.SelfSpeakerProfile{
			DisplayName:      input.Speaker.DisplayName,
			DefaultSpeakerID: input.Speaker.SpeakerID,
			WikiContactID:    input.Speaker.WikiContactID,
		}
		c.selfProfile = selfProf
	}
	res := meetingworkspace.UpsertSpeakerAgentResult{
		Speaker:            binding,
		SelfSpeakerProfile: selfProf,
		StateVersion:       meetingworkspace.SpeakerStateVersion(binding.SpeakerID, &binding),
	}
	if input.OperationID != "" {
		body, _ := json.Marshal(res)
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: body}
	}
	return res, nil
}

func (f *fakeAgentMeetingWorkspaceService) DeleteSpeakerAgent(_ context.Context, input meetingworkspace.DeleteSpeakerAgentInput) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var rk, rh string
	if input.OperationID != "" {
		rk = f.replayKey(input.OwnerAccountID, input.TenantID, input.OperationID)
		rh = f.hashPayload(struct {
			A, T, O, C, S, E string
		}{"speaker_delete", input.TenantID, input.OwnerActorID, input.CaptureID, input.SpeakerID, input.ExpectedStateVersion})
		if prev, ok := f.replays[rk]; ok {
			if prev.requestHash != rh {
				return false, meetingworkspace.ErrIdempotencyConflict
			}
			return true, nil
		}
	}
	c, err := f.ownedLocked(input.TenantID, input.OwnerActorID, input.CaptureID)
	if err != nil {
		return false, err
	}
	var existing *meetingworkspace.SpeakerBinding
	if b, ok := c.speakers[input.SpeakerID]; ok {
		cp := b
		existing = &cp
	}
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != meetingworkspace.SpeakerStateVersion(input.SpeakerID, existing) {
		return false, meetingworkspace.ErrVersionConflict
	}
	if existing == nil {
		return false, meetingworkspace.ErrNotFound
	}
	f.spkDelCalls++
	delete(c.speakers, input.SpeakerID)
	if input.OperationID != "" {
		f.replays[rk] = fakeMeetingReplay{requestHash: rh, body: []byte(`{"deleted":true}`)}
	}
	return true, nil
}

func (f *fakeAgentMeetingWorkspaceService) InspectCaptureState(_ context.Context, tenantID, ownerActorID, captureID string) (meetingworkspace.CaptureHideState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, err := f.ownedLocked(tenantID, ownerActorID, captureID)
	if err != nil {
		return meetingworkspace.CaptureHideState{}, err
	}
	return meetingworkspace.CaptureHideState{
		CaptureSessionID:          c.captureID,
		RoomName:                  c.roomName,
		Status:                    c.status,
		IsHidden:                  c.isHidden,
		MemoVersion:               c.memo.Version,
		TranscriptRevisionVersion: c.revVersion,
		HideStateVersion:          meetingworkspace.HideStateVersion(c.captureID, c.isHidden, c.memo.Version, c.revVersion),
	}, nil
}

func (f *fakeAgentMeetingWorkspaceService) HideMeeting(_ context.Context, tenantID, ownerActorID, captureSessionID string) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, err := f.ownedLocked(tenantID, ownerActorID, captureSessionID)
	if err != nil {
		return false, nil
	}
	f.hideCalls++
	c.isHidden = true
	return true, nil
}

type fakeMeetingWorkspaceAuthorizer struct {
	fn func(ctx context.Context, token, action string) (agentauth.Authorization, error)
}

func (f fakeMeetingWorkspaceAuthorizer) Authorize(ctx context.Context, token, action string) (agentauth.Authorization, error) {
	return f.fn(ctx, token, action)
}

func (f fakeMeetingWorkspaceAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token, action string) (agentauth.Authorization, error) {
	return f.fn(ctx, token, action)
}

type recordedMeetingHideCard struct {
	key     string
	command typedcard.DecisionCommand
	result  typedcard.CreateResult
}

func newMeetingWorkspaceTestApp(
	t *testing.T,
	svc *fakeAgentMeetingWorkspaceService,
	authFn func(ctx context.Context, token, action string) (agentauth.Authorization, error),
	cfgOverride *config.Config,
) (*App, http.Handler, *[]recordedMeetingHideCard) {
	t.Helper()
	cfg := config.Config{
		CORSAllowedOrigins: []string{"https://app.example.com"},
		CookieName:         "teamhub_session",
	}
	if cfgOverride != nil {
		cfg = *cfgOverride
	}
	var cards []recordedMeetingHideCard
	var cardsMu sync.Mutex

	app := &App{
		cfg:                   cfg,
		logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		cliActions:            NewCliActionRegistry(),
		agentAuth:             fakeMeetingWorkspaceAuthorizer{fn: authFn},
		agentMeetingWorkspace: svc,
		agentMeetingHider:     svc,
		cliConfirmationRoom: func(_ context.Context, auth agentauth.Authorization) (string, error) {
			if auth.RoomID != "" {
				return auth.RoomID, nil
			}
			return "room_meta_owner", nil
		},
		cliCreateDecision: func(_ context.Context, roomID, _, key string, digest []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			cardsMu.Lock()
			defer cardsMu.Unlock()
			if cmd.SharedIdempotencyKey != nil && cmd.SharedIdempotencyKey.Key != "" {
				accountID := strings.TrimPrefix(cmd.SharedIdempotencyKey.Scope, "account:")
				tenantID := strings.TrimPrefix(cmd.SharedIdempotencyKey.Operation, "agentMeetingWorkspace:")
				rk := svc.replayKey(accountID, tenantID, cmd.SharedIdempotencyKey.Key)
				sharedHash := "tierc|" + hex.EncodeToString(digest)
				svc.mu.Lock()
				prev, exists := svc.replays[rk]
				if exists && prev.requestHash != sharedHash {
					svc.mu.Unlock()
					return typedcard.CreateResult{}, typedcard.ErrIdempotencyConflict
				}
				svc.replays[rk] = fakeMeetingReplay{requestHash: sharedHash, body: []byte("{}")}
				svc.mu.Unlock()
			}
			exp := time.Date(2026, 12, 29, 6, 15, 0, 0, time.UTC)
			res := typedcard.CreateResult{
				DecisionID: "dec_mtg_hide_1",
				MessageID:  "msg_mtg_hide_1",
				Status:     http.StatusOK,
				ExpiresAt:  &exp,
			}
			cards = append(cards, recordedMeetingHideCard{key: key, command: cmd, result: res})
			return res, nil
		},
	}
	app.registerMeetingWorkspaceCliActionHandlers()
	return app, app.routes(), &cards
}

func makeMeetingWorkspaceAuth(agentType, taskID, policyMode string, externalNonOwner bool) agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			CredentialID:             "cred_1",
			TenantID:                 "tenant_1",
			AgentID:                  "agent_am_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                agentType,
			SponsorActorID:           "actor_human_1",
			UserArtifactOwnerActorID: "actor_human_1",
		},
		RoomID:                     "room_meta_1",
		ParticipantTaskID:          taskID,
		SponsorAccountID:           "account_human_1",
		UserArtifactOwnerAccountID: "account_human_1",
		PolicyMode:                 policyMode,
		ExternalAttribution:        agentauth.ExternalAttribution{ExternalNonOwner: externalNonOwner},
	}
}

func sampleMeetingCapture() *fakeMeetingCapture {
	ts := time.Date(2026, 12, 29, 5, 30, 0, 0, time.UTC)
	seg1 := meetingworkspace.StoredSegment{
		ID:               "seg_1",
		SourceSegmentIDs: []string{"seg_1"},
		StartOffsetMS:    0,
		EndOffsetMS:      5000,
		SpeakerID:        "speaker_0",
		Text:             "Hello team",
	}
	seg2 := meetingworkspace.StoredSegment{
		ID:               "seg_2",
		SourceSegmentIDs: []string{"seg_2"},
		StartOffsetMS:    5000,
		EndOffsetMS:      10000,
		SpeakerID:        "speaker_0",
		Text:             "Let us ship P0-5a",
	}
	return &fakeMeetingCapture{
		tenantID:     "tenant_1",
		ownerActorID: "actor_human_1",
		captureID:    "cap_1",
		roomName:     "Weekly Sync",
		status:       "finalized",
		memo: meetingworkspace.Memo{
			CaptureSessionID: "cap_1",
			MemoMarkdown:     "Initial private note",
			Version:          1,
			UpdatedAt:        &ts,
		},
		segments: []meetingworkspace.StoredSegment{seg1, seg2},
		original: []meetingworkspace.StoredSegment{seg1, seg2},
		speakers: map[string]meetingworkspace.SpeakerBinding{
			"speaker_0": {
				SpeakerID:     "speaker_0",
				FallbackLabel: "Speaker 1",
				DisplayName:   "Alice",
				IsSelf:        false,
				UpdatedAt:     &ts,
			},
		},
	}
}

func doAgentMeetingRequest(handler http.Handler, method, target, token, body string, headers map[string]string) *httptest.ResponseRecorder {
	var bodyReader io.Reader
	if body != "" {
		bodyReader = bytes.NewBufferString(body)
	}
	req := httptest.NewRequest(method, target, bodyReader)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	return w
}

func TestAgentMeetingWorkspaceAuthPolicyMatrix(t *testing.T) {
	t.Parallel()

	endpoints := []struct {
		name     string
		method   string
		path     string
		body     string
		readOnly bool
	}{
		{"memo_get", http.MethodGet, "/api/agent/v1/meetings/memo?capture_id=cap_1", "", true},
		{"memo_set", http.MethodPost, "/api/agent/v1/meetings/memo", `{"capture_id":"cap_1","memo_markdown":"hi","dry_run":true}`, false},
		{"transcript_get", http.MethodGet, "/api/agent/v1/meetings/transcript?capture_id=cap_1", "", true},
		{"transcript_edit", http.MethodPost, "/api/agent/v1/meetings/transcript/edits", `{"capture_id":"cap_1","operation":"reset_to_original","dry_run":true}`, false},
		{"speaker_set", http.MethodPost, "/api/agent/v1/meetings/speakers/set", `{"capture_id":"cap_1","speaker_id":"speaker_0","display_name":"Bob","dry_run":true}`, false},
		{"speaker_delete", http.MethodPost, "/api/agent/v1/meetings/speakers/delete", `{"capture_id":"cap_1","speaker_id":"speaker_0","dry_run":true}`, false},
		{"hide", http.MethodPost, "/api/agent/v1/meetings/hide", `{"capture_id":"cap_1","dry_run":true}`, false},
	}

	identities := []struct {
		name      string
		auth      agentauth.Authorization
		allowRead bool
		allowMut  bool
	}{
		{"anotherme", makeMeetingWorkspaceAuth("anotherme", "", "", false), true, true},
		{"general_agent", makeMeetingWorkspaceAuth("general", "", "", false), false, false},
		{"task_context", makeMeetingWorkspaceAuth("anotherme", "task_1", "", false), false, false},
		{"external_non_owner", makeMeetingWorkspaceAuth("anotherme", "", "", true), false, false},
		{"read_only_sweep", makeMeetingWorkspaceAuth("anotherme", "", agentcredential.PolicyModeReadOnlySweep, false), true, false},
	}

	for _, id := range identities {
		t.Run(id.name, func(t *testing.T) {
			svc := newFakeAgentMeetingWorkspaceService(sampleMeetingCapture())
			_, handler, _ := newMeetingWorkspaceTestApp(t, svc, func(_ context.Context, _ string, action string) (agentauth.Authorization, error) {
				if !agentauth.AllowsAction(id.auth, action) {
					return agentauth.Authorization{}, agentauth.ErrForbidden
				}
				return id.auth, nil
			}, nil)

			for _, ep := range endpoints {
				w := doAgentMeetingRequest(handler, ep.method, ep.path, "th_agent_tok", ep.body, nil)
				if got := w.Header().Get("Cache-Control"); got != "no-store" {
					t.Errorf("%s/%s Cache-Control = %q, want no-store", id.name, ep.name, got)
				}
				wantAllow := id.allowMut
				if ep.readOnly {
					wantAllow = id.allowRead
				}
				if wantAllow && w.Code != http.StatusOK {
					t.Errorf("%s/%s status = %d, want 200; body=%s", id.name, ep.name, w.Code, w.Body.String())
				}
				if !wantAllow && w.Code != http.StatusForbidden {
					t.Errorf("%s/%s status = %d, want 403; body=%s", id.name, ep.name, w.Code, w.Body.String())
				}
			}
		})
	}
}

func TestAgentMeetingWorkspaceStrictInputAndMiddlewareEnvelopes(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingWorkspaceService(sampleMeetingCapture())
	fenceFile := filepath.Join(t.TempDir(), "write.fence")
	_, handler, _ := newMeetingWorkspaceTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	}, &config.Config{
		CORSAllowedOrigins: []string{"https://app.example.com"},
		CookieName:         "teamhub_session",
		WriteFenceFile:     fenceFile,
	})

	// Missing bearer token returns lowercase Agent API envelope + no-store.
	w := doAgentMeetingRequest(handler, http.MethodGet, "/api/agent/v1/meetings/memo?capture_id=cap_1", "", "", nil)
	if w.Code != http.StatusUnauthorized || w.Header().Get("Cache-Control") != "no-store" || !strings.Contains(w.Body.String(), `"unauthenticated"`) {
		t.Fatalf("unauthenticated response = %d %s Cache-Control=%q", w.Code, w.Body.String(), w.Header().Get("Cache-Control"))
	}

	// Query validation: unknown param, duplicate param, bad include_original.
	for _, badURL := range []string{
		"/api/agent/v1/meetings/memo?capture_id=cap_1&extra=1",
		"/api/agent/v1/meetings/memo?capture_id=cap_1&capture_id=cap_2",
		"/api/agent/v1/meetings/transcript?capture_id=cap_1&include_original=1",
		"/api/agent/v1/meetings/transcript?capture_id=../bad",
	} {
		resp := doAgentMeetingRequest(handler, http.MethodGet, badURL, "th_agent_tok", "", nil)
		if resp.Code != http.StatusBadRequest {
			t.Errorf("GET %s status = %d, want 400; body=%s", badURL, resp.Code, resp.Body.String())
		}
	}

	// Strict JSON decoding: missing required memo_markdown (no silent wipe!), explicit null, duplicate key, trailing token, execution claim, nested null in segment_ids.
	badPosts := []struct {
		path string
		body string
	}{
		{"/api/agent/v1/meetings/memo", `{"capture_id":"cap_1"}`},
		{"/api/agent/v1/meetings/memo", `null`},
		{"/api/agent/v1/meetings/memo", `{"capture_id":"cap_1","memo_markdown":null}`},
		{"/api/agent/v1/meetings/memo", `{"capture_id":"cap_1","memo_markdown":"a","memo_markdown":"b"}`},
		{"/api/agent/v1/meetings/memo", `{"capture_id":"cap_1","memo_markdown":"a"}{}`},
		{"/api/agent/v1/meetings/memo", `{"capture_id":"cap_1","memo_markdown":"a","execution_run_id":"run_1"}`},
		{"/api/agent/v1/meetings/memo", `{"capture_id":"cap_1","memo_markdown":"a","expected_state_version":"bad-token"}`},
		{"/api/agent/v1/meetings/transcript/edits", `{"capture_id":"cap_1","operation":"merge_segments","segment_ids":["seg_1",null]}`},
		{"/api/agent/v1/meetings/speakers/set", `{"capture_id":"cap_1","speaker_id":"SPEAKER_0","display_name":"Alice"}`},
	}
	for _, tc := range badPosts {
		resp := doAgentMeetingRequest(handler, http.MethodPost, tc.path, "th_agent_tok", tc.body, nil)
		if resp.Code != http.StatusBadRequest {
			t.Errorf("POST %s %s => status %d, want 400; body=%s", tc.path, tc.body, resp.Code, resp.Body.String())
		}
	}

	// Cross-origin cookie mutation returns lowercase Agent API 403 + no-store.
	corsResp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok", `{"capture_id":"cap_1","memo_markdown":"x"}`, map[string]string{
		"Origin": "https://evil.example.net",
		"Cookie": "teamhub_session=abc",
	})
	if corsResp.Code != http.StatusForbidden || corsResp.Header().Get("Cache-Control") != "no-store" || !strings.Contains(corsResp.Body.String(), `"forbidden"`) {
		t.Fatalf("CORS response = %d %s Cache-Control=%q", corsResp.Code, corsResp.Body.String(), corsResp.Header().Get("Cache-Control"))
	}

	// Active write fence returns lowercase Agent API 503 + Retry-After + X-TeamHub-Write-Fence + no-store.
	if err := os.WriteFile(fenceFile, []byte("upgrading"), 0o600); err != nil {
		t.Fatal(err)
	}
	fenceResp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", `{"capture_id":"cap_1"}`, nil)
	if fenceResp.Code != http.StatusServiceUnavailable ||
		fenceResp.Header().Get("Retry-After") == "" ||
		fenceResp.Header().Get("X-TeamHub-Write-Fence") != "upgrading" ||
		fenceResp.Header().Get("Cache-Control") != "no-store" ||
		!strings.Contains(fenceResp.Body.String(), `"dependency_unavailable"`) {
		t.Fatalf("write fence response = %d headers=%v body=%s", fenceResp.Code, fenceResp.Header(), fenceResp.Body.String())
	}
}

func TestAgentMeetingWorkspaceDryRunCASIdempotencyAndSanitization(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingWorkspaceService(sampleMeetingCapture())
	_, handler, _ := newMeetingWorkspaceTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	}, nil)

	// 1. Read memo and get state_version.
	getW := doAgentMeetingRequest(handler, http.MethodGet, "/api/agent/v1/meetings/memo?capture_id=cap_1", "th_agent_tok", "", nil)
	if getW.Code != http.StatusOK {
		t.Fatalf("get memo = %d %s", getW.Code, getW.Body.String())
	}
	var memo teamhubagentapi.AgentMeetingMemo
	if err := json.Unmarshal(getW.Body.Bytes(), &memo); err != nil {
		t.Fatal(err)
	}

	// 2. Dry-run with secret-like text sanitizes preview and does NOT mutate or consume operation_id.
	dryW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"Review https://dl.test/f?sig=supersecret123","dry_run":true,"expected_state_version":"`+memo.StateVersion+`","operation_id":"op_memo_1"}`, nil)
	if dryW.Code != http.StatusOK {
		t.Fatalf("dry-run memo = %d %s", dryW.Code, dryW.Body.String())
	}
	if strings.Contains(dryW.Body.String(), "supersecret123") {
		t.Fatalf("dry-run leaked signed query secret: %s", dryW.Body.String())
	}
	if svc.putMemoCalls != 0 {
		t.Fatalf("dry-run mutated memo (%d calls)", svc.putMemoCalls)
	}

	// 3. Live save using the SAME operation_id succeeds (dry-run did not consume it).
	liveBody := `{"capture_id":"cap_1","memo_markdown":"Updated note","expected_state_version":"` + memo.StateVersion + `","operation_id":"op_memo_1"}`
	save1 := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok", liveBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_memo_1",
	})
	if save1.Code != http.StatusOK || svc.putMemoCalls != 1 {
		t.Fatalf("live save1 = %d calls=%d body=%s", save1.Code, svc.putMemoCalls, save1.Body.String())
	}

	// 4. Exact replay returns identical 200 without re-executing.
	replay := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok", liveBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_memo_1",
	})
	if replay.Code != http.StatusOK || svc.putMemoCalls != 1 {
		t.Fatalf("replay = %d calls=%d body=%s", replay.Code, svc.putMemoCalls, replay.Body.String())
	}

	// 5. Reusing operation_id with different payload fails 409 idempotency_conflict.
	conflictOp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"Different note","operation_id":"op_memo_1"}`, nil)
	if conflictOp.Code != http.StatusConflict || !strings.Contains(conflictOp.Body.String(), `"idempotency_conflict"`) {
		t.Fatalf("idempotency conflict = %d %s", conflictOp.Code, conflictOp.Body.String())
	}

	// 6. Cross-tier reuse of op_memo_1 on Tier C meetings.hide fails 409 idempotency_conflict.
	crossTier := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","operation_id":"op_memo_1"}`, nil)
	if crossTier.Code != http.StatusConflict || !strings.Contains(crossTier.Body.String(), `"idempotency_conflict"`) {
		t.Fatalf("cross-tier conflict = %d %s", crossTier.Code, crossTier.Body.String())
	}

	// 7. Stale expected_state_version returns 409 version_conflict without poisoning a fresh op_id.
	stale := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"Stale write","expected_state_version":"`+memo.StateVersion+`","operation_id":"op_fresh_1"}`, nil)
	if stale.Code != http.StatusConflict || !strings.Contains(stale.Body.String(), `"version_conflict"`) {
		t.Fatalf("stale write = %d %s", stale.Code, stale.Body.String())
	}
	// Fresh op_id must still work after prior failed write.
	retryFresh := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"Recovered write","operation_id":"op_fresh_1"}`, nil)
	if retryFresh.Code != http.StatusOK {
		t.Fatalf("fresh op after failed write = %d %s", retryFresh.Code, retryFresh.Body.String())
	}

	// 8. Header vs body operation_id mismatch fails 400.
	mismatchOp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"x","operation_id":"op_a"}`, map[string]string{
			"X-TeamHub-Operation-Id": "op_b",
		})
	if mismatchOp.Code != http.StatusBadRequest {
		t.Fatalf("operation_id mismatch = %d %s", mismatchOp.Code, mismatchOp.Body.String())
	}

	// 9. Speaker set dry-run surfaces save_self_profile in frozen_diff.
	spkDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_1","speaker_id":"speaker_0","display_name":"Me","is_self":true,"dry_run":true}`, nil)
	if spkDry.Code != http.StatusOK || !strings.Contains(spkDry.Body.String(), `"save_self_profile"`) || !strings.Contains(spkDry.Body.String(), `self_speaker_profile`) {
		t.Fatalf("speaker set dry-run = %d %s", spkDry.Code, spkDry.Body.String())
	}

	// 10. Transcript edit dry-run rejects invalid segment with 400.
	badEditDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
		`{"capture_id":"cap_1","operation":"edit_text","segment_id":"missing_seg","text":"fixed","dry_run":true}`, nil)
	if badEditDry.Code != http.StatusBadRequest {
		t.Fatalf("bad transcript edit dry-run = %d %s", badEditDry.Code, badEditDry.Body.String())
	}
}

func TestAgentMeetingWorkspaceHideConfirmationTOCTOUAndAlreadyHidden(t *testing.T) {
	t.Parallel()

	svc := newFakeAgentMeetingWorkspaceService(sampleMeetingCapture())
	app, handler, cards := newMeetingWorkspaceTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	}, nil)

	// 1. Non-existent capture returns 404 without leaking existence.
	notFoundW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok", `{"capture_id":"cap_missing"}`, nil)
	if notFoundW.Code != http.StatusNotFound {
		t.Fatalf("missing capture hide = %d %s", notFoundW.Code, notFoundW.Body.String())
	}

	// 2. Live hide on visible capture opens confirmation card with redacted rationale.
	hideW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","rationale":"Remove test call https://dl.test/a?token=secret999","operation_id":"op_hide_1"}`, nil)
	if hideW.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("hide request = %d cards=%d body=%s", hideW.Code, len(*cards), hideW.Body.String())
	}
	card := (*cards)[0].command.CliActionConfirmation
	if card == nil || card.Request.ActionCode != "meetings.hide" {
		t.Fatalf("unexpected confirmation card: %+v", card)
	}
	if strings.Contains(card.View.AgentRationale, "secret999") {
		t.Fatalf("confirmation card rationale leaked secret: %q", card.View.AgentRationale)
	}

	// 3. TOCTOU fails closed if memo changes before Sponsor approval.
	handlerExec, ok := app.cliActions.Lookup(cliActionCodeMeetingsHide)
	if !ok {
		t.Fatal("meetings.hide executor not registered")
	}
	if err := handlerExec.CheckTOCTOU(context.Background(), card.Request); err != nil {
		t.Fatalf("CheckTOCTOU before drift failed: %v", err)
	}
	// Simulate concurrent memo update -> CheckTOCTOU must reject!
	svc.mu.Lock()
	svc.captures["cap_1"].memo.Version = 99
	svc.mu.Unlock()
	if err := handlerExec.CheckTOCTOU(context.Background(), card.Request); err == nil {
		t.Fatal("expected CheckTOCTOU to fail after memo drift")
	}
	// Restore version and execute approval -> HideMeeting runs and marks hidden.
	svc.mu.Lock()
	svc.captures["cap_1"].memo.Version = 1
	svc.mu.Unlock()
	res, err := handlerExec.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.Request)
	if err != nil || res.Status != "succeeded" || svc.hideCalls != 1 {
		t.Fatalf("executeMeetingHide = (%+v, %v), hideCalls=%d", res, err, svc.hideCalls)
	}

	// 4. Already-hidden capture: --dry-run returns affected_count=0; live POST fails 409 without opening a card.
	dryHidden := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","dry_run":true}`, nil)
	if dryHidden.Code != http.StatusOK || !strings.Contains(dryHidden.Body.String(), `"affected_count":0`) {
		t.Fatalf("dry-run already hidden = %d %s", dryHidden.Code, dryHidden.Body.String())
	}
	liveHidden := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","operation_id":"op_hide_2"}`, nil)
	if liveHidden.Code != http.StatusConflict || !strings.Contains(liveHidden.Body.String(), `"version_conflict"`) || len(*cards) != 1 {
		t.Fatalf("live already hidden = %d cards=%d body=%s", liveHidden.Code, len(*cards), liveHidden.Body.String())
	}
}
