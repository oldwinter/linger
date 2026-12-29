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
	"regexp"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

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
	mu            sync.Mutex
	captures      map[string]*fakeMeetingCapture
	replays       map[string]fakeMeetingReplay
	wikiContacts  map[string]string // wikiContactID -> matching contactDocumentID
	contactDocs   map[string]bool   // valid contactDocumentIDs
	now           time.Time
	putMemoCalls  int
	editCalls     int
	spkSetCalls   int
	spkDelCalls   int
	hideCalls     int
	validateCalls int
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
		captures:     m,
		replays:      map[string]fakeMeetingReplay{},
		wikiContacts: map[string]string{"contact_alice": "doc_alice"},
		contactDocs:  map[string]bool{"doc_alice": true, "doc_bob": true},
		now:          time.Date(2026, 12, 29, 6, 0, 0, 0, time.UTC),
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
	segOrder := make([]string, 0)
	counts := map[string]int{}
	for _, seg := range c.segments {
		if seg.SpeakerID != "" {
			if _, seen := counts[seg.SpeakerID]; !seen {
				segOrder = append(segOrder, seg.SpeakerID)
			}
			counts[seg.SpeakerID]++
		}
	}
	explicit := make([]meetingworkspace.SpeakerBinding, 0, len(c.speakers))
	for _, b := range c.speakers {
		explicit = append(explicit, b)
	}
	speakers := meetingworkspace.ResolveEffectiveSpeakers(segOrder, counts, explicit, c.selfProfile)
	spkByID := make(map[string]meetingworkspace.SpeakerBinding, len(speakers))
	for _, s := range speakers {
		spkByID[s.SpeakerID] = s
	}
	segs := make([]meetingworkspace.ResolvedSegment, 0, len(c.segments))
	for _, seg := range c.segments {
		rs := meetingworkspace.ResolvedSegment{StoredSegment: seg}
		if seg.SpeakerID != "" {
			if resolved, ok := spkByID[seg.SpeakerID]; ok {
				rs.SpeakerName = resolved.DisplayName
				rs.SpeakerIsSelf = resolved.IsSelf
				rs.WikiContactID = resolved.WikiContactID
				rs.ContactDocumentID = resolved.ContactDocumentID
			}
		}
		segs = append(segs, rs)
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
	if !(c.memo.Version > 0 && c.memo.MemoMarkdown == input.MemoMarkdown) {
		f.putMemoCalls++
		f.now = f.now.Add(time.Second)
		ts := f.now
		c.memo = meetingworkspace.Memo{
			CaptureSessionID: c.captureID,
			MemoMarkdown:     input.MemoMarkdown,
			Version:          c.memo.Version + 1,
			UpdatedAt:        &ts,
		}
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
	if !(input.Edit.Operation == "reset_to_original" && meetingworkspace.IsResetToOriginalNoOp(c.revVersion, c.hasEdits, c.segments, c.original)) {
		nextSegs, hasEdits, err := meetingworkspace.ApplyTranscriptEdit(c.segments, c.original, input.Edit)
		if err != nil {
			return meetingworkspace.TranscriptWorkspace{}, err
		}
		if _, err := meetingworkspace.EncodeTranscriptRevisionSegments(nextSegs); err != nil {
			return meetingworkspace.TranscriptWorkspace{}, err
		}
		f.editCalls++
		f.now = f.now.Add(time.Second)
		ts := f.now
		c.segments = nextSegs
		c.hasEdits = hasEdits
		c.revVersion++
		c.revUpdatedAt = &ts
	}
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
	if err := f.validateContactsLocked(input.Speaker.WikiContactID, input.Speaker.ContactDocumentID); err != nil {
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
	segCount := 0
	for _, seg := range c.segments {
		if seg.SpeakerID == input.Speaker.SpeakerID {
			segCount++
		}
	}
	binding := meetingworkspace.SpeakerBinding{
		SpeakerID:         input.Speaker.SpeakerID,
		FallbackLabel:     "Speaker",
		DisplayName:       input.Speaker.DisplayName,
		WikiContactID:     input.Speaker.WikiContactID,
		ContactDocumentID: input.Speaker.ContactDocumentID,
		IsSelf:            input.Speaker.IsSelf,
		SegmentCount:      segCount,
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

func (f *fakeAgentMeetingWorkspaceService) validateContactsLocked(wikiContactID, contactDocID string) error {
	var matchedDocID string
	if wikiContactID != "" {
		docID, ok := f.wikiContacts[wikiContactID]
		if !ok {
			return meetingworkspace.ErrNotFound
		}
		matchedDocID = docID
	}
	if contactDocID != "" {
		if !f.contactDocs[contactDocID] {
			return meetingworkspace.ErrNotFound
		}
		if matchedDocID != "" && matchedDocID != contactDocID {
			return meetingworkspace.ErrInvalidInput
		}
	}
	return nil
}

func (f *fakeAgentMeetingWorkspaceService) ValidateSpeakerContactReferences(_ context.Context, _, _, wikiContactID, contactDocID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.validateCalls++
	return f.validateContactsLocked(wikiContactID, contactDocID)
}

func (f *fakeAgentMeetingWorkspaceService) HideMeetingAgent(_ context.Context, tenantID, ownerActorID, captureID, expectedStateVersion string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	c, err := f.ownedLocked(tenantID, ownerActorID, captureID)
	if err != nil {
		return err
	}
	if c.isHidden {
		return meetingworkspace.ErrVersionConflict
	}
	live := meetingworkspace.HideStateVersion(c.captureID, c.isHidden, c.memo.Version, c.revVersion)
	if expectedStateVersion == "" || live != expectedStateVersion {
		return meetingworkspace.ErrVersionConflict
	}
	f.hideCalls++
	c.isHidden = true
	return nil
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

	cardByKey := map[string]struct {
		digest string
		result typedcard.CreateResult
	}{}

	app := &App{
		cfg:                   cfg,
		logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		cliActions:            NewCliActionRegistry(),
		agentAuth:             fakeMeetingWorkspaceAuthorizer{fn: authFn},
		agentMeetingWorkspace: svc,
		cliConfirmationRoom: func(_ context.Context, auth agentauth.Authorization) (string, error) {
			if auth.RoomID != "" {
				return auth.RoomID, nil
			}
			return "room_meta_owner", nil
		},
		cliCreateDecision: func(_ context.Context, roomID, _, key string, digest []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			// Always enforce production typedcard draft validation so invalid
			// RiskLevel/RiskFlags/View fields can never slip past test doubles.
			if cmd.CliActionConfirmation != nil {
				if _, _, err := typedcard.ValidateCliActionDraft(*cmd.CliActionConfirmation); err != nil {
					return typedcard.CreateResult{}, err
				}
			}
			cardsMu.Lock()
			defer cardsMu.Unlock()
			digestHex := hex.EncodeToString(digest)
			roomKey := roomID + "|" + key
			if prev, exists := cardByKey[roomKey]; exists {
				if prev.digest != digestHex {
					return typedcard.CreateResult{}, typedcard.ErrIdempotencyConflict
				}
				replay := prev.result
				replay.Replay = true
				return replay, nil
			}
			if cmd.SharedIdempotencyKey != nil && cmd.SharedIdempotencyKey.Key != "" {
				accountID := strings.TrimPrefix(cmd.SharedIdempotencyKey.Scope, "account:")
				tenantID := strings.TrimPrefix(cmd.SharedIdempotencyKey.Operation, "agentMeetingWorkspace:")
				rk := svc.replayKey(accountID, tenantID, cmd.SharedIdempotencyKey.Key)
				sharedHash := "tierc|" + digestHex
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
			cardByKey[roomKey] = struct {
				digest string
				result typedcard.CreateResult
			}{digest: digestHex, result: res}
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

	// Query validation: unknown param, duplicate param, bad include_original, malformed percent-encoding.
	for _, badURL := range []string{
		"/api/agent/v1/meetings/memo?capture_id=cap_1&extra=1",
		"/api/agent/v1/meetings/memo?capture_id=cap_1&capture_id=cap_2",
		"/api/agent/v1/meetings/memo?capture_id=cap_1&bad=%ZZ",
		"/api/agent/v1/meetings/transcript?capture_id=cap_1&include_original=1",
		"/api/agent/v1/meetings/transcript?capture_id=cap_1&include_original=%ZZ",
		"/api/agent/v1/meetings/transcript?capture_id=../bad",
	} {
		resp := doAgentMeetingRequest(handler, http.MethodGet, badURL, "th_agent_tok", "", nil)
		if resp.Code != http.StatusBadRequest {
			t.Errorf("GET %s status = %d, want 400; body=%s", badURL, resp.Code, resp.Body.String())
		}
	}

	// All 5 POST endpoints must reject arbitrary query params (?dry_run=true) with 400 and zero mutation.
	postWithQuery := []struct {
		path string
		body string
	}{
		{"/api/agent/v1/meetings/memo?dry_run=true", `{"capture_id":"cap_1","memo_markdown":"mutated"}`},
		{"/api/agent/v1/meetings/transcript/edits?dry_run=true", `{"capture_id":"cap_1","operation":"edit_text","segment_id":"seg_1","text":"mutated"}`},
		{"/api/agent/v1/meetings/speakers/set?dry_run=true", `{"capture_id":"cap_1","speaker_id":"speaker_0","display_name":"Mutated"}`},
		{"/api/agent/v1/meetings/speakers/delete?dry_run=true", `{"capture_id":"cap_1","speaker_id":"speaker_0"}`},
		{"/api/agent/v1/meetings/hide?dry_run=true", `{"capture_id":"cap_1"}`},
	}
	for _, tc := range postWithQuery {
		resp := doAgentMeetingRequest(handler, http.MethodPost, tc.path, "th_agent_tok", tc.body, nil)
		if resp.Code != http.StatusBadRequest {
			t.Errorf("POST %s => status %d, want 400; body=%s", tc.path, resp.Code, resp.Body.String())
		}
	}
	if svc.putMemoCalls != 0 || svc.editCalls != 0 || svc.spkSetCalls != 0 || svc.spkDelCalls != 0 || svc.hideCalls != 0 {
		t.Fatalf("POST with query string must never mutate state: memo=%d edit=%d spkSet=%d spkDel=%d hide=%d",
			svc.putMemoCalls, svc.editCalls, svc.spkSetCalls, svc.spkDelCalls, svc.hideCalls)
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

	// 2. Live hide on visible capture opens confirmation card with valid high/irreversible metadata and redacted rationale.
	hideW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","rationale":"Remove test call https://dl.test/a?token=secret999","operation_id":"op_hide_1"}`, nil)
	if hideW.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("hide request = %d cards=%d body=%s", hideW.Code, len(*cards), hideW.Body.String())
	}
	card := (*cards)[0].command.CliActionConfirmation
	if card == nil || card.Request.ActionCode != "meetings.hide" {
		t.Fatalf("unexpected confirmation card: %+v", card)
	}
	if card.View.RiskLevel != typedcard.CliActionRiskLevelHigh || len(card.View.RiskFlags) != 1 || card.View.RiskFlags[0] != typedcard.CliActionRiskFlagIrreversible {
		t.Fatalf("unexpected confirmation card risk metadata: level=%q flags=%v", card.View.RiskLevel, card.View.RiskFlags)
	}
	if strings.Contains(card.View.AgentRationale, "secret999") {
		t.Fatalf("confirmation card rationale leaked secret: %q", card.View.AgentRationale)
	}
	// Verify real typedcard validation rejects invalid medium/destructive drafts.
	badCard := *card
	badCard.View.RiskLevel = "medium"
	badCard.View.RiskFlags = []string{"destructive"}
	if _, _, err := typedcard.ValidateCliActionDraft(badCard); err == nil {
		t.Fatal("expected typedcard.ValidateCliActionDraft to reject medium/destructive")
	}

	// 2b. P2-2: Identical retry with op_hide_1 replays existing card; changing rationale
	//     (even changing a secret that redacts identically) or expected_state_version
	//     fails closed with 409 idempotency_conflict.
	replayW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","rationale":"Remove test call https://dl.test/a?token=secret999","operation_id":"op_hide_1"}`, nil)
	if replayW.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("identical hide replay = %d cards=%d body=%s", replayW.Code, len(*cards), replayW.Body.String())
	}
	changedSecretW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","rationale":"Remove test call https://dl.test/a?token=othersecret","operation_id":"op_hide_1"}`, nil)
	if changedSecretW.Code != http.StatusConflict || !strings.Contains(changedSecretW.Body.String(), `"idempotency_conflict"`) {
		t.Fatalf("changed rationale hide retry = %d %s", changedSecretW.Code, changedSecretW.Body.String())
	}
	changedVersionW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/hide", "th_agent_tok",
		`{"capture_id":"cap_1","rationale":"Remove test call https://dl.test/a?token=secret999","expected_state_version":"`+card.Request.ExpectedStateVersion+`","operation_id":"op_hide_1"}`, nil)
	if changedVersionW.Code != http.StatusConflict || !strings.Contains(changedVersionW.Body.String(), `"idempotency_conflict"`) {
		t.Fatalf("omitted vs explicit expected_state_version hide retry = %d %s", changedVersionW.Code, changedVersionW.Body.String())
	}

	// 3. TOCTOU fails closed in BOTH CheckTOCTOU and atomic executeMeetingHide if memo changes before approval.
	handlerExec, ok := app.cliActions.Lookup(cliActionCodeMeetingsHide)
	if !ok {
		t.Fatal("meetings.hide executor not registered")
	}
	if err := handlerExec.CheckTOCTOU(context.Background(), card.Request); err != nil {
		t.Fatalf("CheckTOCTOU before drift failed: %v", err)
	}
	// Simulate concurrent memo update -> both CheckTOCTOU and atomic Execute must reject without hiding!
	svc.mu.Lock()
	svc.captures["cap_1"].memo.Version = 99
	svc.mu.Unlock()
	if err := handlerExec.CheckTOCTOU(context.Background(), card.Request); err == nil {
		t.Fatal("expected CheckTOCTOU to fail after memo drift")
	}
	driftRes, driftErr := handlerExec.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.Request)
	if driftErr != nil || driftRes.Status != "failed" || !strings.Contains(driftRes.Outcome, "state_conflict") || svc.hideCalls != 0 {
		t.Fatalf("executeMeetingHide on drift = (%+v, %v), hideCalls=%d", driftRes, driftErr, svc.hideCalls)
	}
	// Restore version and execute approval -> atomic HideMeetingAgent runs and marks hidden.
	svc.mu.Lock()
	svc.captures["cap_1"].memo.Version = 1
	svc.mu.Unlock()
	res, err := handlerExec.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.Request)
	if err != nil || res.Status != "succeeded" || svc.hideCalls != 1 {
		t.Fatalf("executeMeetingHide = (%+v, %v), hideCalls=%d", res, err, svc.hideCalls)
	}
	// Already-hidden concurrent race at Execute time fails closed with state_conflict.
	againRes, againErr := handlerExec.Execute(context.Background(), typedcard.ClaimedDecision{TenantID: "tenant_1"}, card.Request)
	if againErr != nil || againRes.Status != "failed" || !strings.Contains(againRes.Outcome, "state_conflict") || svc.hideCalls != 1 {
		t.Fatalf("executeMeetingHide already-hidden = (%+v, %v), hideCalls=%d", againRes, againErr, svc.hideCalls)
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

func TestAgentMeetingWorkspaceRound1HardeningRegressions(t *testing.T) {
	t.Parallel()

	ts := time.Date(2026, 12, 29, 5, 30, 0, 0, time.UTC)
	cap64 := strings.Repeat("c", 64)
	spk64 := strings.Repeat("s", 64)

	capMain := sampleMeetingCapture()
	capMain.memo = meetingworkspace.Memo{CaptureSessionID: "cap_1", MemoMarkdown: "", Version: 0}
	capMain.speakers["speaker_0"] = meetingworkspace.SpeakerBinding{
		SpeakerID:     "speaker_0",
		FallbackLabel: "Speaker 1",
		DisplayName:   "Old Self",
		IsSelf:        true,
		UpdatedAt:     &ts,
	}
	capMain.selfProfile = &meetingworkspace.SelfSpeakerProfile{
		DisplayName:      "Owner Profile",
		DefaultSpeakerID: "speaker_0",
		WikiContactID:    "contact_alice",
	}

	capLong := sampleMeetingCapture()
	capLong.captureID = cap64
	capLong.memo.CaptureSessionID = cap64
	capLong.speakers = map[string]meetingworkspace.SpeakerBinding{
		spk64: {
			SpeakerID:     spk64,
			FallbackLabel: "Speaker",
			DisplayName:   "Long Speaker",
			UpdatedAt:     &ts,
		},
	}

	// Capture whose transcript hits the 4 MiB JSON-encoded cap via HTML-escaped '<'
	// while remaining below the 1,000,000 rune aggregate cap.
	capHTML := sampleMeetingCapture()
	capHTML.captureID = "cap_html"
	capHTML.memo.CaptureSessionID = "cap_html"
	chunk := strings.Repeat("<", 20_000)
	bigSegs := make([]meetingworkspace.StoredSegment, 35)
	for i := range bigSegs {
		bigSegs[i] = meetingworkspace.StoredSegment{
			ID:               "seg_" + string(rune('a'+(i%26))) + "_" + strings.Repeat("0", i/26),
			SourceSegmentIDs: []string{"orig"},
			StartOffsetMS:    int64(i * 1000),
			EndOffsetMS:      int64((i + 1) * 1000),
			SpeakerID:        "speaker_0",
			Text:             chunk,
		}
	}
	bigSegs[0].ID = "seg_target"
	bigSegs[0].Text = "short"
	capHTML.segments = bigSegs
	capHTML.original = append([]meetingworkspace.StoredSegment(nil), bigSegs...)

	svc := newFakeAgentMeetingWorkspaceService(capMain, capLong, capHTML)
	_, handler, _ := newMeetingWorkspaceTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	}, nil)

	// P2-3: Initial empty memo (v0) dry-run reports affected_count=1 and v0->v1;
	// live creates v1; subsequent identical write dry-run reports affected_count=0
	// and live is a true no-op keeping v1.
	dryInit := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"","dry_run":true}`, nil)
	if dryInit.Code != http.StatusOK || !strings.Contains(dryInit.Body.String(), `"affected_count":1`) || !strings.Contains(dryInit.Body.String(), `"state_after":"v1"`) {
		t.Fatalf("v0 empty memo dry-run = %d %s", dryInit.Code, dryInit.Body.String())
	}
	liveInit := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":""}`, nil)
	if liveInit.Code != http.StatusOK || svc.putMemoCalls != 1 {
		t.Fatalf("v0 empty memo live = %d calls=%d %s", liveInit.Code, svc.putMemoCalls, liveInit.Body.String())
	}
	dryNoOp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":"","dry_run":true}`, nil)
	if dryNoOp.Code != http.StatusOK || !strings.Contains(dryNoOp.Body.String(), `"affected_count":0`) || !strings.Contains(dryNoOp.Body.String(), `"state_after":"v1"`) {
		t.Fatalf("v1 identical memo dry-run = %d %s", dryNoOp.Code, dryNoOp.Body.String())
	}
	liveNoOp := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/memo", "th_agent_tok",
		`{"capture_id":"cap_1","memo_markdown":""}`, nil)
	if liveNoOp.Code != http.StatusOK || svc.putMemoCalls != 1 || !strings.Contains(liveNoOp.Body.String(), `"version":1`) {
		t.Fatalf("v1 identical memo live = %d calls=%d %s", liveNoOp.Code, svc.putMemoCalls, liveNoOp.Body.String())
	}

	// P2-3: Clean transcript reset_to_original dry-run reports affected_count=0 and state_after=v0;
	// live is a true no-op keeping revision_version=0.
	dryResetClean := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
		`{"capture_id":"cap_1","operation":"reset_to_original","dry_run":true}`, nil)
	if dryResetClean.Code != http.StatusOK || !strings.Contains(dryResetClean.Body.String(), `"affected_count":0`) || !strings.Contains(dryResetClean.Body.String(), `"state_after":"v0"`) {
		t.Fatalf("clean reset dry-run = %d %s", dryResetClean.Code, dryResetClean.Body.String())
	}
	liveResetClean := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
		`{"capture_id":"cap_1","operation":"reset_to_original"}`, nil)
	if liveResetClean.Code != http.StatusOK || svc.editCalls != 0 || !strings.Contains(liveResetClean.Body.String(), `"revision_version":0`) {
		t.Fatalf("clean reset live = %d calls=%d %s", liveResetClean.Code, svc.editCalls, liveResetClean.Body.String())
	}

	// P2-4: speakers set --dry-run validates contact references (404 missing, 400 mismatched).
	missingContact := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_1","speaker_id":"speaker_1","display_name":"Bob","wiki_contact_id":"missing_contact","dry_run":true}`, nil)
	if missingContact.Code != http.StatusNotFound {
		t.Fatalf("missing contact dry-run = %d %s", missingContact.Code, missingContact.Body.String())
	}
	mismatchContact := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_1","speaker_id":"speaker_1","display_name":"Alice","wiki_contact_id":"contact_alice","contact_document_id":"doc_bob","dry_run":true}`, nil)
	if mismatchContact.Code != http.StatusBadRequest {
		t.Fatalf("mismatched contact dry-run = %d %s", mismatchContact.Code, mismatchContact.Body.String())
	}

	// P2-5: HTML-escaped '<' pushing revision JSON over 4 MiB fails 400 in BOTH dry-run and live.
	bigEditBody := `{"capture_id":"cap_html","operation":"edit_text","segment_id":"seg_target","text":"` + chunk + `","dry_run":true}`
	htmlDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok", bigEditBody, nil)
	if htmlDry.Code != http.StatusBadRequest {
		t.Fatalf("HTML-escaped >4MiB dry-run = %d, want 400; body=%s", htmlDry.Code, htmlDry.Body.String())
	}
	bigLiveBody := `{"capture_id":"cap_html","operation":"edit_text","segment_id":"seg_target","text":"` + chunk + `"}`
	htmlLive := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok", bigLiveBody, nil)
	if htmlLive.Code != http.StatusBadRequest {
		t.Fatalf("HTML-escaped >4MiB live = %d, want 400; body=%s", htmlLive.Code, htmlLive.Body.String())
	}

	// P2-6 & R2-P2-4: speakers set --self dry-run previews clearing previous self speaker +
	// setting target + updating self_speaker_profile (affected_count=3 + multi_item).
	selfTransfer := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_1","speaker_id":"speaker_1","display_name":"New Self","is_self":true,"dry_run":true}`, nil)
	if selfTransfer.Code != http.StatusOK ||
		!strings.Contains(selfTransfer.Body.String(), `"affected_count":3`) ||
		!strings.Contains(selfTransfer.Body.String(), `"multi_item"`) ||
		!strings.Contains(selfTransfer.Body.String(), `"cleared_self_speaker"`) ||
		!strings.Contains(selfTransfer.Body.String(), `"self_speaker_profile"`) {
		t.Fatalf("self transfer dry-run = %d %s", selfTransfer.Code, selfTransfer.Body.String())
	}

	// P2-6: speakers delete dry-run previews SelfSpeakerProfile re-application instead of fallback/false.
	delSelfProfile := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/delete", "th_agent_tok",
		`{"capture_id":"cap_1","speaker_id":"speaker_0","dry_run":true}`, nil)
	if delSelfProfile.Code != http.StatusOK {
		t.Fatalf("delete self_speaker_profile dry-run = %d %s", delSelfProfile.Code, delSelfProfile.Body.String())
	}
	var delPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(delSelfProfile.Body.Bytes(), &delPlan); err != nil {
		t.Fatal(err)
	}
	hasOwnerAfter := false
	hasIsSelfTrue := false
	for _, ch := range delPlan.FrozenDiff.Changes {
		if ch.Field == "display_name" && ch.After != nil && *ch.After == "Owner Profile" {
			hasOwnerAfter = true
		}
		if ch.Field == "is_self" && ch.Before != nil && *ch.Before == "true" && ch.After != nil && *ch.After == "true" {
			hasIsSelfTrue = true
		}
	}
	if delPlan.FrozenDiff.StateAfter == nil || *delPlan.FrozenDiff.StateAfter != "self_profile_default" || !hasOwnerAfter || !hasIsSelfTrue {
		t.Fatalf("delete self_speaker_profile dry-run = %s", delSelfProfile.Body.String())
	}

	// P2-7: speakers set live + idempotency replay return real segment_count=2 matching transcript get.
	spkLiveBody := `{"capture_id":"cap_1","speaker_id":"speaker_0","display_name":"Alice Updated","operation_id":"op_spk_cnt_1"}`
	spkLive1 := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok", spkLiveBody, nil)
	if spkLive1.Code != http.StatusOK || !strings.Contains(spkLive1.Body.String(), `"segment_count":2`) {
		t.Fatalf("speakers set live segment_count = %d %s", spkLive1.Code, spkLive1.Body.String())
	}
	spkReplay := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok", spkLiveBody, nil)
	if spkReplay.Code != http.StatusOK || !strings.Contains(spkReplay.Body.String(), `"segment_count":2`) {
		t.Fatalf("speakers set replay segment_count = %d %s", spkReplay.Code, spkReplay.Body.String())
	}

	// P2-11: Two 64-char IDs keep frozen_diff.target_id = capture_id (64 <= 128) and put speaker_id in changes.
	for _, ep := range []struct {
		path string
		body string
	}{
		{"/api/agent/v1/meetings/speakers/set", `{"capture_id":"` + cap64 + `","speaker_id":"` + spk64 + `","display_name":"Long","dry_run":true}`},
		{"/api/agent/v1/meetings/speakers/delete", `{"capture_id":"` + cap64 + `","speaker_id":"` + spk64 + `","dry_run":true}`},
	} {
		w := doAgentMeetingRequest(handler, http.MethodPost, ep.path, "th_agent_tok", ep.body, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("%s 64-char IDs = %d %s", ep.path, w.Code, w.Body.String())
		}
		var plan teamhubagentapi.AgentDryRunPlan
		if err := json.Unmarshal(w.Body.Bytes(), &plan); err != nil {
			t.Fatal(err)
		}
		if plan.FrozenDiff.TargetId != cap64 || len(plan.FrozenDiff.TargetId) > 128 {
			t.Fatalf("%s target_id = %q (len=%d), want %q", ep.path, plan.FrozenDiff.TargetId, len(plan.FrozenDiff.TargetId), cap64)
		}
		foundSpkField := false
		for _, ch := range plan.FrozenDiff.Changes {
			if ch.Field == "speaker_id" && ch.After != nil && *ch.After == spk64 {
				foundSpkField = true
			}
		}
		if !foundSpkField {
			t.Fatalf("%s missing explicit speaker_id change in frozen_diff: %s", ep.path, w.Body.String())
		}
	}
}

func TestAgentMeetingWorkspaceRound2ResidualP2Regressions(t *testing.T) {
	t.Parallel()

	ts := time.Date(2026, 12, 29, 6, 30, 0, 0, time.UTC)

	// R2-P2-1: Stale clean revision (revVersion=1, hasEdits=false) where live original
	// ASR gained a newly appended segment MUST refresh in both dry-run and live write.
	capStaleClean := sampleMeetingCapture()
	capStaleClean.captureID = "cap_stale"
	capStaleClean.memo.CaptureSessionID = "cap_stale"
	capStaleClean.revVersion = 1
	capStaleClean.revUpdatedAt = &ts
	capStaleClean.hasEdits = false
	capStaleClean.segments = capStaleClean.original[:1]
	capStaleClean.original = append([]meetingworkspace.StoredSegment(nil), capStaleClean.original...)

	// R2-P2-2: v0 captures with 2001 original segments and with >4 MiB HTML-escaped '<'
	// MUST succeed as true no-ops on reset_to_original in both dry-run and live write.
	cap2001 := sampleMeetingCapture()
	cap2001.captureID = "cap_2001"
	cap2001.memo.CaptureSessionID = "cap_2001"
	segs2001 := make([]meetingworkspace.StoredSegment, meetingworkspace.MaxTranscriptSegments+1)
	for i := range segs2001 {
		segs2001[i] = meetingworkspace.StoredSegment{
			ID: "s_" + strconv.Itoa(i), SourceSegmentIDs: []string{"s_" + strconv.Itoa(i)},
			StartOffsetMS: int64(i * 100), EndOffsetMS: int64((i + 1) * 100),
			SpeakerID: "speaker_0", Text: "ok",
		}
	}
	cap2001.segments = segs2001
	cap2001.original = append([]meetingworkspace.StoredSegment(nil), segs2001...)

	capHTMLv0 := sampleMeetingCapture()
	capHTMLv0.captureID = "cap_html_v0"
	capHTMLv0.memo.CaptureSessionID = "cap_html_v0"
	htmlChunk := strings.Repeat("<", 20_000)
	segsHTML := make([]meetingworkspace.StoredSegment, 35)
	for i := range segsHTML {
		segsHTML[i] = meetingworkspace.StoredSegment{
			ID: "h_" + strconv.Itoa(i), SourceSegmentIDs: []string{"h_" + strconv.Itoa(i)},
			StartOffsetMS: int64(i * 1000), EndOffsetMS: int64((i + 1) * 1000),
			SpeakerID: "speaker_0", Text: htmlChunk,
		}
	}
	capHTMLv0.segments = segsHTML
	capHTMLv0.original = append([]meetingworkspace.StoredSegment(nil), segsHTML...)

	// R2-P2-3 & R2-P2-4: Capture with unbound speaker_a inheriting SelfSpeakerProfile,
	// unbound speaker_b, and a bound zero-segment speaker_ghost matching SelfSpeakerProfile.
	capSpk := sampleMeetingCapture()
	capSpk.captureID = "cap_spk"
	capSpk.memo.CaptureSessionID = "cap_spk"
	capSpk.segments = []meetingworkspace.StoredSegment{
		{ID: "sa_1", SourceSegmentIDs: []string{"sa_1"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: "speaker_a", Text: "From A"},
		{ID: "sb_1", SourceSegmentIDs: []string{"sb_1"}, StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: "speaker_b", Text: "From B"},
	}
	capSpk.original = append([]meetingworkspace.StoredSegment(nil), capSpk.segments...)
	capSpk.speakers = map[string]meetingworkspace.SpeakerBinding{}
	capSpk.selfProfile = &meetingworkspace.SelfSpeakerProfile{
		DisplayName:      "Owner Default",
		DefaultSpeakerID: "speaker_a",
		WikiContactID:    "contact_alice",
	}

	capGhost := sampleMeetingCapture()
	capGhost.captureID = "cap_ghost"
	capGhost.memo.CaptureSessionID = "cap_ghost"
	capGhost.segments = []meetingworkspace.StoredSegment{
		{ID: "sg_1", SourceSegmentIDs: []string{"sg_1"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: "speaker_a", Text: "Only A"},
	}
	capGhost.original = append([]meetingworkspace.StoredSegment(nil), capGhost.segments...)
	capGhost.speakers = map[string]meetingworkspace.SpeakerBinding{
		"speaker_ghost": {
			SpeakerID:     "speaker_ghost",
			FallbackLabel: "Speaker",
			DisplayName:   "Ghost Binding",
			IsSelf:        false,
			UpdatedAt:     &ts,
		},
	}
	capGhost.selfProfile = &meetingworkspace.SelfSpeakerProfile{
		DisplayName:      "Owner Ghost",
		DefaultSpeakerID: "speaker_ghost",
	}

	svc := newFakeAgentMeetingWorkspaceService(capStaleClean, cap2001, capHTMLv0, capSpk, capGhost)
	_, handler, _ := newMeetingWorkspaceTestApp(t, svc, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	}, nil)

	// 1. R2-P2-1: Stale clean revision dry-run (affected_count=1, v1->v2) & live refresh (v2, 2 segments).
	staleDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
		`{"capture_id":"cap_stale","operation":"reset_to_original","dry_run":true}`, nil)
	if staleDry.Code != http.StatusOK ||
		!strings.Contains(staleDry.Body.String(), `"affected_count":1`) ||
		!strings.Contains(staleDry.Body.String(), `"state_after":"v2"`) {
		t.Fatalf("R2-P2-1 stale clean dry-run = %d %s", staleDry.Code, staleDry.Body.String())
	}
	staleLive := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
		`{"capture_id":"cap_stale","operation":"reset_to_original"}`, nil)
	if staleLive.Code != http.StatusOK || svc.editCalls != 1 {
		t.Fatalf("R2-P2-1 stale clean live = %d calls=%d %s", staleLive.Code, svc.editCalls, staleLive.Body.String())
	}
	var staleResp teamhubagentapi.AgentMeetingTranscriptWorkspace
	if err := json.Unmarshal(staleLive.Body.Bytes(), &staleResp); err != nil {
		t.Fatal(err)
	}
	if staleResp.RevisionVersion != 2 || len(staleResp.Segments) != 2 {
		t.Fatalf("R2-P2-1 refreshed transcript = (v%d, segs=%d), want (v2, 2)", staleResp.RevisionVersion, len(staleResp.Segments))
	}

	// 2. R2-P2-2: v0 reset_to_original with 2001 segments and with >4 MiB HTML-escaped '<'
	//    succeeds with 200 / affected_count=0 in dry-run and 200 unchanged in live.
	for _, capID := range []string{"cap_2001", "cap_html_v0"} {
		dryW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
			`{"capture_id":"`+capID+`","operation":"reset_to_original","dry_run":true}`, nil)
		if dryW.Code != http.StatusOK || !strings.Contains(dryW.Body.String(), `"affected_count":0`) {
			t.Fatalf("R2-P2-2 %s dry-run = %d %s", capID, dryW.Code, dryW.Body.String())
		}
		callsBefore := svc.editCalls
		liveW := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/transcript/edits", "th_agent_tok",
			`{"capture_id":"`+capID+`","operation":"reset_to_original"}`, nil)
		if liveW.Code != http.StatusOK || svc.editCalls != callsBefore || !strings.Contains(liveW.Body.String(), `"revision_version":0`) {
			t.Fatalf("R2-P2-2 %s live = %d calls=%d->%d %s", capID, liveW.Code, callsBefore, svc.editCalls, liveW.Body.String())
		}
	}

	// 3. R2-P2-3(a) & R2-P2-4: Unbound speaker_a inherits default SelfSpeakerProfile;
	//    setting speaker_b --self --no-save-self-profile previews speaker_a losing self & contact
	//    with affected_count=1 and NO multi_item.
	setNoSaveDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_spk","speaker_id":"speaker_b","display_name":"Guest Self","is_self":true,"save_as_self_profile":false,"dry_run":true}`, nil)
	if setNoSaveDry.Code != http.StatusOK {
		t.Fatalf("R2-P2-3(a) dry-run = %d %s", setNoSaveDry.Code, setNoSaveDry.Body.String())
	}
	var planNoSave teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(setNoSaveDry.Body.Bytes(), &planNoSave); err != nil {
		t.Fatal(err)
	}
	if planNoSave.AffectedCount != 1 {
		t.Fatalf("R2-P2-4 --no-save-self-profile affected_count = %d, want 1", planNoSave.AffectedCount)
	}
	for _, rf := range planNoSave.RiskFlags {
		if rf == teamhubagentapi.AgentDryRunRiskFlagMultiItem {
			t.Fatalf("R2-P2-4 unexpected multi_item flag for affected_count=1: %v", planNoSave.RiskFlags)
		}
	}
	foundALostSelf := false
	for _, ch := range planNoSave.FrozenDiff.Changes {
		if ch.Field == "effective_speaker" &&
			ch.Before != nil && strings.HasPrefix(*ch.Before, "speaker_a: ") && strings.Contains(*ch.Before, "is_self=true") && strings.Contains(*ch.Before, "contact_alice") &&
			ch.After != nil && strings.HasPrefix(*ch.After, "speaker_a: ") && strings.Contains(*ch.After, "is_self=false") && !strings.Contains(*ch.After, "contact_alice") {
			foundALostSelf = true
		}
	}
	if !foundALostSelf {
		t.Fatalf("R2-P2-3(a) preview missed speaker_a losing inherited self/contact: %s", setNoSaveDry.Body.String())
	}

	// 4. R2-P2-4: First --self with default save_self_profile=true yields affected_count=2 + multi_item.
	firstSelfSaveDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_spk","speaker_id":"speaker_b","display_name":"Owner B","is_self":true,"dry_run":true}`, nil)
	if firstSelfSaveDry.Code != http.StatusOK {
		t.Fatalf("R2-P2-4 first --self dry-run = %d %s", firstSelfSaveDry.Code, firstSelfSaveDry.Body.String())
	}
	var planFirstSelf teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(firstSelfSaveDry.Body.Bytes(), &planFirstSelf); err != nil {
		t.Fatal(err)
	}
	hasMultiItem := false
	for _, rf := range planFirstSelf.RiskFlags {
		if rf == teamhubagentapi.AgentDryRunRiskFlagMultiItem {
			hasMultiItem = true
		}
	}
	if planFirstSelf.AffectedCount != 2 || !hasMultiItem {
		t.Fatalf("R2-P2-4 first --self save_self_profile=true = (count=%d, flags=%v), want (2, multi_item)", planFirstSelf.AffectedCount, planFirstSelf.RiskFlags)
	}

	// 5. R2-P2-3(b): Commit speaker_b --self --no-save-self-profile, then dry-run deleting speaker_b ->
	//    previews speaker_a regaining inherited Owner Default self & contact_alice!
	liveSetB := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"cap_spk","speaker_id":"speaker_b","display_name":"Guest Self","is_self":true,"save_as_self_profile":false}`, nil)
	if liveSetB.Code != http.StatusOK {
		t.Fatalf("live set speaker_b = %d %s", liveSetB.Code, liveSetB.Body.String())
	}
	delBDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/delete", "th_agent_tok",
		`{"capture_id":"cap_spk","speaker_id":"speaker_b","dry_run":true}`, nil)
	if delBDry.Code != http.StatusOK {
		t.Fatalf("R2-P2-3(b) delete speaker_b dry-run = %d %s", delBDry.Code, delBDry.Body.String())
	}
	var planDelB teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(delBDry.Body.Bytes(), &planDelB); err != nil {
		t.Fatal(err)
	}
	foundARegainedSelf := false
	for _, ch := range planDelB.FrozenDiff.Changes {
		if ch.Field == "effective_speaker" &&
			ch.Before != nil && strings.HasPrefix(*ch.Before, "speaker_a: ") && strings.Contains(*ch.Before, "is_self=false") &&
			ch.After != nil && strings.HasPrefix(*ch.After, "speaker_a: ") && strings.Contains(*ch.After, "is_self=true") && strings.Contains(*ch.After, "contact_alice") {
			foundARegainedSelf = true
		}
	}
	if !foundARegainedSelf {
		t.Fatalf("R2-P2-3(b) delete preview missed speaker_a regaining inherited self/contact: %s", delBDry.Body.String())
	}

	// 6. R2-P2-3(c): Deleting a bound zero-segment speaker_ghost (even matching SelfSpeakerProfile)
	//    previews disappearance (state_after="removed", presence bound->removed) instead of phantom fallback.
	delGhostDry := doAgentMeetingRequest(handler, http.MethodPost, "/api/agent/v1/meetings/speakers/delete", "th_agent_tok",
		`{"capture_id":"cap_ghost","speaker_id":"speaker_ghost","dry_run":true}`, nil)
	if delGhostDry.Code != http.StatusOK {
		t.Fatalf("R2-P2-3(c) delete ghost dry-run = %d %s", delGhostDry.Code, delGhostDry.Body.String())
	}
	var planDelGhost teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(delGhostDry.Body.Bytes(), &planDelGhost); err != nil {
		t.Fatal(err)
	}
	hasPresenceRemoved := false
	for _, ch := range planDelGhost.FrozenDiff.Changes {
		if ch.Field == "presence" && ch.Before != nil && *ch.Before == "bound" && ch.After != nil && *ch.After == "removed" {
			hasPresenceRemoved = true
		}
	}
	if planDelGhost.FrozenDiff.StateAfter == nil || *planDelGhost.FrozenDiff.StateAfter != "removed" || !hasPresenceRemoved {
		t.Fatalf("R2-P2-3(c) zero-segment speaker delete preview = %s", delGhostDry.Body.String())
	}

	// 7. R3-P2-1: 64-char capture_id + 64-char speaker_id inherited-profile ripple plans
	//    on BOTH speakers set --self --no-save-self-profile AND speakers delete MUST satisfy
	//    every agent-dry-run.yaml OpenAPI schema constraint (fixed snake_case field <= 64,
	//    before/after <= 240, target_id <= 128, summary <= 320, changes <= 32).
	fieldRe := regexp.MustCompile(`^[a-z][a-z0-9_]{0,63}$`)
	assertDryRunPlanSchema := func(label string, plan teamhubagentapi.AgentDryRunPlan) {
		t.Helper()
		if len(plan.FrozenDiff.TargetId) == 0 || len(plan.FrozenDiff.TargetId) > 128 {
			t.Fatalf("%s target_id length=%d out of [1,128]", label, len(plan.FrozenDiff.TargetId))
		}
		if utf8.RuneCountInString(plan.FrozenDiff.Summary) == 0 || utf8.RuneCountInString(plan.FrozenDiff.Summary) > 320 {
			t.Fatalf("%s summary runes=%d out of [1,320]", label, utf8.RuneCountInString(plan.FrozenDiff.Summary))
		}
		if len(plan.FrozenDiff.Changes) > 32 {
			t.Fatalf("%s changes count=%d exceeds 32", label, len(plan.FrozenDiff.Changes))
		}
		for _, ch := range plan.FrozenDiff.Changes {
			if !fieldRe.MatchString(ch.Field) {
				t.Fatalf("%s invalid dry-run change field %q (must match ^[a-z][a-z0-9_]{0,63}$)", label, ch.Field)
			}
			if ch.Before != nil && utf8.RuneCountInString(*ch.Before) > 240 {
				t.Fatalf("%s field %q before exceeds 240 runes", label, ch.Field)
			}
			if ch.After != nil && utf8.RuneCountInString(*ch.After) > 240 {
				t.Fatalf("%s field %q after exceeds 240 runes", label, ch.Field)
			}
		}
	}

	cap64 := strings.Repeat("c", 64)
	spkA64 := "a" + strings.Repeat("1", 63)
	spkB64 := "b" + strings.Repeat("2", 63)
	capLongRipple := sampleMeetingCapture()
	capLongRipple.captureID = cap64
	capLongRipple.memo.CaptureSessionID = cap64
	capLongRipple.segments = []meetingworkspace.StoredSegment{
		{ID: "la_1", SourceSegmentIDs: []string{"la_1"}, StartOffsetMS: 0, EndOffsetMS: 1000, SpeakerID: spkA64, Text: "A"},
		{ID: "lb_1", SourceSegmentIDs: []string{"lb_1"}, StartOffsetMS: 1000, EndOffsetMS: 2000, SpeakerID: spkB64, Text: "B"},
	}
	capLongRipple.original = append([]meetingworkspace.StoredSegment(nil), capLongRipple.segments...)
	capLongRipple.speakers = map[string]meetingworkspace.SpeakerBinding{}
	capLongRipple.selfProfile = &meetingworkspace.SelfSpeakerProfile{
		DisplayName:      "Owner Long",
		DefaultSpeakerID: spkA64,
		WikiContactID:    "contact_alice",
	}
	svcLong := newFakeAgentMeetingWorkspaceService(capLongRipple)
	_, handlerLong, _ := newMeetingWorkspaceTestApp(t, svcLong, func(_ context.Context, _, _ string) (agentauth.Authorization, error) {
		return makeMeetingWorkspaceAuth("anotherme", "", "", false), nil
	}, nil)

	longSetDry := doAgentMeetingRequest(handlerLong, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"`+cap64+`","speaker_id":"`+spkB64+`","display_name":"Guest B","is_self":true,"save_as_self_profile":false,"dry_run":true}`, nil)
	if longSetDry.Code != http.StatusOK {
		t.Fatalf("R3-P2-1 long set dry-run = %d %s", longSetDry.Code, longSetDry.Body.String())
	}
	var longSetPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(longSetDry.Body.Bytes(), &longSetPlan); err != nil {
		t.Fatal(err)
	}
	assertDryRunPlanSchema("long_set_ripple", longSetPlan)

	longSetLive := doAgentMeetingRequest(handlerLong, http.MethodPost, "/api/agent/v1/meetings/speakers/set", "th_agent_tok",
		`{"capture_id":"`+cap64+`","speaker_id":"`+spkB64+`","display_name":"Guest B","is_self":true,"save_as_self_profile":false}`, nil)
	if longSetLive.Code != http.StatusOK {
		t.Fatalf("R3-P2-1 long set live = %d %s", longSetLive.Code, longSetLive.Body.String())
	}
	longDelDry := doAgentMeetingRequest(handlerLong, http.MethodPost, "/api/agent/v1/meetings/speakers/delete", "th_agent_tok",
		`{"capture_id":"`+cap64+`","speaker_id":"`+spkB64+`","dry_run":true}`, nil)
	if longDelDry.Code != http.StatusOK {
		t.Fatalf("R3-P2-1 long delete dry-run = %d %s", longDelDry.Code, longDelDry.Body.String())
	}
	var longDelPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(longDelDry.Body.Bytes(), &longDelPlan); err != nil {
		t.Fatal(err)
	}
	assertDryRunPlanSchema("long_delete_ripple", longDelPlan)
}
