package app

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

var libraryGalleryReadOnlyAllowlistRoutes = []string{
	http.MethodGet + " /api/agent/v1/library/gallery",
}

type fakeGalleryRecord struct {
	accountID string
	tenantID  string
	item      document.GalleryItem
	hidden    bool
	trashed   bool
	nonRaster bool
}

type fakeGalleryReplay struct {
	requestHash string
	body        []byte
}

type fakeAgentLibraryGalleryService struct {
	mu           sync.Mutex
	records      map[string]*fakeGalleryRecord
	replays      map[string]fakeGalleryReplay
	listCalls    int
	inspectCalls int
	hideCalls    int
	restoreCalls int
	restoreAll   int
	clearCalls   int
	lastListIn   document.ListGalleryInput
	lastClearIn  document.ClearAgentGalleryInput
}

func newFakeAgentLibraryGalleryService(records ...*fakeGalleryRecord) *fakeAgentLibraryGalleryService {
	m := make(map[string]*fakeGalleryRecord, len(records))
	for _, rec := range records {
		cp := *rec
		m[rec.item.DocumentVersionID] = &cp
	}
	return &fakeAgentLibraryGalleryService{
		records: m,
		replays: map[string]fakeGalleryReplay{},
	}
}

func (f *fakeAgentLibraryGalleryService) eligibleLocked(rec *fakeGalleryRecord, accountID, tenantID string) bool {
	return rec != nil &&
		rec.accountID == accountID &&
		rec.tenantID == tenantID &&
		!rec.trashed &&
		!rec.nonRaster
}

func (f *fakeAgentLibraryGalleryService) ListGallery(_ context.Context, input document.ListGalleryInput) (document.GalleryPage, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.listCalls++
	f.lastListIn = input

	if input.Origin != "" &&
		input.Origin != document.GalleryOriginAll &&
		input.Origin != document.GalleryOriginGenerated &&
		input.Origin != document.GalleryOriginUploaded {
		return document.GalleryPage{}, document.ErrInvalidInput
	}
	if input.Limit < 1 || input.Limit > document.MaxGalleryPageLimit {
		return document.GalleryPage{}, document.ErrInvalidInput
	}

	var matched []document.GalleryItem
	hiddenCount := 0
	roomCounts := map[string]*document.GalleryRoomSummary{}
	qLower := strings.ToLower(strings.TrimSpace(input.Query))

	for _, rec := range f.records {
		if !f.eligibleLocked(rec, input.AccountID, input.TenantID) {
			continue
		}
		if rec.hidden {
			hiddenCount++
		}
		if rec.hidden != input.HiddenOnly {
			continue
		}
		if input.Origin != "" && input.Origin != document.GalleryOriginAll && string(rec.item.Origin) != string(input.Origin) {
			continue
		}
		if rec.item.RoomID != "" {
			if rs, ok := roomCounts[rec.item.RoomID]; ok {
				rs.ImageCount++
			} else {
				roomCounts[rec.item.RoomID] = &document.GalleryRoomSummary{
					ID:         rec.item.RoomID,
					Name:       rec.item.RoomName,
					ImageCount: 1,
				}
			}
		}
		if input.RoomID != "" && rec.item.RoomID != input.RoomID {
			continue
		}
		if qLower != "" &&
			!strings.Contains(strings.ToLower(rec.item.Filename), qLower) &&
			!strings.Contains(strings.ToLower(rec.item.RoomName), qLower) {
			continue
		}
		matched = append(matched, rec.item)
	}

	sort.Slice(matched, func(i, j int) bool {
		if !matched[i].CreatedAt.Equal(matched[j].CreatedAt) {
			return matched[i].CreatedAt.After(matched[j].CreatedAt)
		}
		return matched[i].DocumentVersionID > matched[j].DocumentVersionID
	})

	total := len(matched)
	hasMore := false
	nextCursor := ""
	if len(matched) > input.Limit {
		hasMore = true
		matched = matched[:input.Limit]
		nextCursor = "cur_" + matched[len(matched)-1].DocumentVersionID
	}

	rooms := make([]document.GalleryRoomSummary, 0, len(roomCounts))
	for _, rs := range roomCounts {
		rooms = append(rooms, *rs)
	}
	sort.Slice(rooms, func(i, j int) bool { return rooms[i].ID < rooms[j].ID })

	return document.GalleryPage{
		Items:       matched,
		TotalCount:  total,
		HiddenCount: hiddenCount,
		Rooms:       rooms,
		NextCursor:  nextCursor,
		HasMore:     hasMore,
	}, nil
}

func (f *fakeAgentLibraryGalleryService) InspectGalleryItem(_ context.Context, accountID, tenantID, documentVersionID string) (document.GalleryItemState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inspectCalls++
	rec, ok := f.records[documentVersionID]
	if !ok || !f.eligibleLocked(rec, accountID, tenantID) {
		return document.GalleryItemState{}, document.ErrNotFound
	}
	return document.GalleryItemState{
		DocumentVersionID: rec.item.DocumentVersionID,
		DocumentID:        rec.item.DocumentID,
		Filename:          rec.item.Filename,
		Hidden:            rec.hidden,
		StateVersion:      document.GalleryItemStateVersion(accountID, tenantID, rec.item.DocumentVersionID, rec.hidden),
	}, nil
}

func (f *fakeAgentLibraryGalleryService) HideAgentGalleryItem(_ context.Context, input document.HideAgentGalleryItemInput) (document.HideAgentGalleryItemResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	replayKey := input.AccountID + "|" + input.TenantID + "|" + input.OperationID
	reqHash := "hide|" + input.TenantID + "|" + input.DocumentVersionID + "|" + input.ExpectedStateVersion
	if input.OperationID != "" {
		if existing, ok := f.replays[replayKey]; ok {
			if existing.requestHash != reqHash {
				return document.HideAgentGalleryItemResult{}, document.ErrIdempotencyConflict
			}
			var saved document.HideAgentGalleryItemResult
			_ = json.Unmarshal(existing.body, &saved)
			return saved, nil
		}
	}
	f.hideCalls++
	rec, ok := f.records[input.DocumentVersionID]
	if !ok || !f.eligibleLocked(rec, input.AccountID, input.TenantID) {
		return document.HideAgentGalleryItemResult{}, document.ErrNotFound
	}
	currentVersion := document.GalleryItemStateVersion(input.AccountID, input.TenantID, rec.item.DocumentVersionID, rec.hidden)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != currentVersion {
		return document.HideAgentGalleryItemResult{}, document.ErrVersionConflict
	}
	rec.hidden = true
	res := document.HideAgentGalleryItemResult{
		DocumentVersionID: rec.item.DocumentVersionID,
		Hidden:            true,
	}
	if input.OperationID != "" {
		body, _ := json.Marshal(res)
		f.replays[replayKey] = fakeGalleryReplay{requestHash: reqHash, body: body}
	}
	return res, nil
}

func (f *fakeAgentLibraryGalleryService) RestoreAgentGalleryItem(_ context.Context, input document.RestoreAgentGalleryItemInput) (document.RestoreGalleryItemResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	replayKey := input.AccountID + "|" + input.TenantID + "|" + input.OperationID
	reqHash := "restore|" + input.TenantID + "|" + input.DocumentVersionID + "|" + input.ExpectedStateVersion
	if input.OperationID != "" {
		if existing, ok := f.replays[replayKey]; ok {
			if existing.requestHash != reqHash {
				return document.RestoreGalleryItemResult{}, document.ErrIdempotencyConflict
			}
			var saved document.RestoreGalleryItemResult
			_ = json.Unmarshal(existing.body, &saved)
			return saved, nil
		}
	}
	f.restoreCalls++
	rec, ok := f.records[input.DocumentVersionID]
	if !ok || !f.eligibleLocked(rec, input.AccountID, input.TenantID) {
		return document.RestoreGalleryItemResult{}, document.ErrNotFound
	}
	currentVersion := document.GalleryItemStateVersion(input.AccountID, input.TenantID, rec.item.DocumentVersionID, rec.hidden)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != currentVersion {
		return document.RestoreGalleryItemResult{}, document.ErrVersionConflict
	}
	wasHidden := rec.hidden
	rec.hidden = false
	res := document.RestoreGalleryItemResult{
		DocumentVersionID: rec.item.DocumentVersionID,
		Restored:          wasHidden,
	}
	if input.OperationID != "" {
		body, _ := json.Marshal(res)
		f.replays[replayKey] = fakeGalleryReplay{requestHash: reqHash, body: body}
	}
	return res, nil
}

func (f *fakeAgentLibraryGalleryService) restorableIDsLocked(accountID, tenantID string) []string {
	var ids []string
	for _, rec := range f.records {
		if f.eligibleLocked(rec, accountID, tenantID) && rec.hidden {
			ids = append(ids, rec.item.DocumentVersionID)
		}
	}
	sort.Strings(ids)
	return ids
}

func (f *fakeAgentLibraryGalleryService) PlanRestoreAllGallery(_ context.Context, accountID, tenantID string) (document.GalleryRestoreAllPlan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ids := f.restorableIDsLocked(accountID, tenantID)
	return document.GalleryRestoreAllPlan{
		TargetVersionIDs: ids,
		HiddenCount:      len(ids),
		StateVersion:     document.GalleryRestoreAllStateVersion(accountID, tenantID, ids),
	}, nil
}

func (f *fakeAgentLibraryGalleryService) RestoreAllAgentGallery(_ context.Context, input document.RestoreAllAgentGalleryInput) (document.RestoreAllGalleryResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	replayKey := input.AccountID + "|" + input.TenantID + "|" + input.OperationID
	reqHash := "restore_all|" + input.TenantID + "|" + input.ExpectedStateVersion
	if input.OperationID != "" {
		if existing, ok := f.replays[replayKey]; ok {
			if existing.requestHash != reqHash {
				return document.RestoreAllGalleryResult{}, document.ErrIdempotencyConflict
			}
			var saved document.RestoreAllGalleryResult
			_ = json.Unmarshal(existing.body, &saved)
			return saved, nil
		}
	}
	f.restoreAll++
	ids := f.restorableIDsLocked(input.AccountID, input.TenantID)
	currentVersion := document.GalleryRestoreAllStateVersion(input.AccountID, input.TenantID, ids)
	if input.ExpectedStateVersion != "" && input.ExpectedStateVersion != currentVersion {
		return document.RestoreAllGalleryResult{}, document.ErrVersionConflict
	}
	for _, id := range ids {
		f.records[id].hidden = false
	}
	res := document.RestoreAllGalleryResult{RestoredCount: len(ids)}
	if input.OperationID != "" {
		body, _ := json.Marshal(res)
		f.replays[replayKey] = fakeGalleryReplay{requestHash: reqHash, body: body}
	}
	return res, nil
}

func (f *fakeAgentLibraryGalleryService) clearableIDsLocked(input document.ClearGalleryInput) ([]string, string) {
	var ids []string
	roomName := ""
	for _, rec := range f.records {
		if !f.eligibleLocked(rec, input.AccountID, input.TenantID) {
			continue
		}
		if input.RoomID != "" && rec.item.RoomID == input.RoomID && roomName == "" {
			roomName = rec.item.RoomName
		}
		if rec.hidden {
			continue
		}
		if input.Origin != "" && input.Origin != document.GalleryOriginAll && string(rec.item.Origin) != string(input.Origin) {
			continue
		}
		if input.RoomID != "" && rec.item.RoomID != input.RoomID {
			continue
		}
		ids = append(ids, rec.item.DocumentVersionID)
	}
	sort.Strings(ids)
	return ids, roomName
}

func (f *fakeAgentLibraryGalleryService) PlanClearGallery(_ context.Context, input document.ClearGalleryInput) (document.GalleryClearPlan, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	origin := input.Origin
	if origin == "" {
		origin = document.GalleryOriginAll
	}
	ids, roomName := f.clearableIDsLocked(input)
	return document.GalleryClearPlan{
		TargetVersionIDs: ids,
		VisibleCount:     len(ids),
		RoomName:         roomName,
		StateVersion:     document.GalleryClearStateVersion(input.AccountID, input.TenantID, origin, input.RoomID, ids),
	}, nil
}

func (f *fakeAgentLibraryGalleryService) ClearAgentGallery(_ context.Context, input document.ClearAgentGalleryInput) (document.ClearGalleryResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clearCalls++
	f.lastClearIn = input
	origin := input.Origin
	if origin == "" {
		origin = document.GalleryOriginAll
	}
	ids, _ := f.clearableIDsLocked(document.ClearGalleryInput{
		AccountID: input.AccountID,
		TenantID:  input.TenantID,
		Origin:    origin,
		RoomID:    input.RoomID,
	})
	if len(ids) == 0 {
		return document.ClearGalleryResult{}, document.ErrVersionConflict
	}
	currentVersion := document.GalleryClearStateVersion(input.AccountID, input.TenantID, origin, input.RoomID, ids)
	if input.ExpectedStateVersion == "" || input.ExpectedStateVersion != currentVersion {
		return document.ClearGalleryResult{}, document.ErrVersionConflict
	}
	for _, id := range ids {
		f.records[id].hidden = true
	}
	return document.ClearGalleryResult{HiddenCount: len(ids)}, nil
}

type policyEnforcingGalleryAuthorizer struct {
	mu              sync.Mutex
	auth            agentauth.Authorization
	activeSweep     bool
	isLegacyChecked int
}

func (p *policyEnforcingGalleryAuthorizer) IsLegacyReadOnlySweep(_ context.Context, token string) (bool, error) {
	if !strings.HasPrefix(token, "th_agent_") {
		return false, nil
	}
	p.mu.Lock()
	p.isLegacyChecked++
	active := p.activeSweep
	p.mu.Unlock()
	return active, nil
}

func (p *policyEnforcingGalleryAuthorizer) Authorize(ctx context.Context, _ string, action string) (agentauth.Authorization, error) {
	p.mu.Lock()
	auth := p.auth
	activeSweep := p.activeSweep
	p.mu.Unlock()
	if activeSweep {
		auth.PolicyMode = agentcredential.PolicyModeReadOnlySweep
	} else if auth.PolicyMode == "" {
		auth.PolicyMode = agentcredential.PolicyModeDefault
	}
	policy, ok := agentauth.LookupActionPolicy(action)
	if !ok {
		return agentauth.Authorization{}, agentauth.ErrForbidden
	}
	if auth.IsReadOnlySweep() && !agentauth.ReadOnlySweepAllowedAction(ctx, action) {
		return agentauth.Authorization{}, agentauth.ErrReadOnlySweepForbidden
	}
	if auth.ParticipantTaskID != "" && !policy.TaskContextAllowed {
		return agentauth.Authorization{}, agentauth.ErrTaskContextForbidden
	}
	if auth.ExternalAttribution.ExternalNonOwner && !policy.ExternalNonOwnerAllowed {
		return agentauth.Authorization{}, agentauth.ErrExternalNonOwnerForbidden
	}
	if !policy.GeneralAgentAllowed && (auth.Principal == nil || auth.AgentType != "anotherme") {
		return agentauth.Authorization{}, agentauth.ErrForbidden
	}
	return auth, nil
}

func (p *policyEnforcingGalleryAuthorizer) AuthorizeInTx(ctx context.Context, _ pgx.Tx, token, action string) (agentauth.Authorization, error) {
	return p.Authorize(ctx, token, action)
}

type recordedGalleryCard struct {
	key          string
	roomID       string
	actionDigest string
	status       string
	expiresAt    time.Time
	command      typedcard.DecisionCommand
	result       typedcard.CreateResult
}

type fakeGalleryCardStore struct {
	mu      sync.Mutex
	now     time.Time
	svc     *fakeAgentLibraryGalleryService
	cards   []*recordedGalleryCard
	keyBind map[string]struct {
		hash []byte
		card *recordedGalleryCard
	}
}

func newFakeGalleryCardStore(svc *fakeAgentLibraryGalleryService) *fakeGalleryCardStore {
	return &fakeGalleryCardStore{
		now: time.Date(2026, 12, 28, 12, 20, 0, 0, time.UTC),
		svc: svc,
		keyBind: map[string]struct {
			hash []byte
			card *recordedGalleryCard
		}{},
	}
}

func (s *fakeGalleryCardStore) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.cards)
}

func (s *fakeGalleryCardStore) cardAt(idx int) *recordedGalleryCard {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cards[idx]
}

func (s *fakeGalleryCardStore) setStatus(decisionID, status string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, card := range s.cards {
		if card.result.DecisionID == decisionID {
			card.status = status
		}
	}
}

func (s *fakeGalleryCardStore) advanceClock(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

func (s *fakeGalleryCardStore) create(_ context.Context, roomID, _, key string, digest []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if existing, ok := s.keyBind[key]; ok {
		if !bytes.Equal(existing.hash, digest) {
			return typedcard.CreateResult{}, typedcard.ErrIdempotencyConflict
		}
		if existing.card.status != "pending" || !existing.card.expiresAt.After(s.now) {
			return typedcard.CreateResult{}, typedcard.ErrConflict
		}
		replay := existing.card.result
		replay.Replay = true
		return replay, nil
	}

	// Mirror production SharedIdempotencyKey lookup against Tier B gallery replays.
	var sharedReplayKey string
	sharedDigestStr := "tierc|" + hex.EncodeToString(digest)
	if command.SharedIdempotencyKey != nil && command.SharedIdempotencyKey.Key != "" && s.svc != nil {
		accountID := strings.TrimPrefix(command.SharedIdempotencyKey.Scope, "account:")
		tenantID := strings.TrimPrefix(command.SharedIdempotencyKey.Operation, "agentGallery:")
		sharedReplayKey = accountID + "|" + tenantID + "|" + command.SharedIdempotencyKey.Key
		s.svc.mu.Lock()
		existing, exists := s.svc.replays[sharedReplayKey]
		s.svc.mu.Unlock()
		if exists && existing.requestHash != sharedDigestStr {
			return typedcard.CreateResult{}, typedcard.ErrIdempotencyConflict
		}
	}

	var actionDigest string
	if command.CliActionConfirmation != nil {
		actionDigest = command.CliActionConfirmation.Request.ActionDigest
	}
	// Production semantics: reuse an active pending card with identical action_digest
	// AND persist the new operation_id key binding (plus shared key binding).
	for i := len(s.cards) - 1; i >= 0; i-- {
		card := s.cards[i]
		if card.roomID == roomID &&
			card.actionDigest == actionDigest &&
			card.status == "pending" &&
			card.expiresAt.After(s.now) {
			s.keyBind[key] = struct {
				hash []byte
				card *recordedGalleryCard
			}{hash: append([]byte(nil), digest...), card: card}
			if sharedReplayKey != "" && s.svc != nil {
				s.svc.mu.Lock()
				s.svc.replays[sharedReplayKey] = fakeGalleryReplay{requestHash: sharedDigestStr, body: []byte("{}")}
				s.svc.mu.Unlock()
			}
			replay := card.result
			replay.Replay = true
			return replay, nil
		}
	}

	exp := s.now.Add(10 * time.Minute)
	idx := len(s.cards) + 1
	res := typedcard.CreateResult{
		DecisionID: "dec_gal_" + string(rune('0'+idx)),
		MessageID:  "msg_gal_" + string(rune('0'+idx)),
		Status:     http.StatusOK,
		ExpiresAt:  &exp,
	}
	entry := &recordedGalleryCard{
		key:          key,
		roomID:       roomID,
		actionDigest: actionDigest,
		status:       "pending",
		expiresAt:    exp,
		command:      command,
		result:       res,
	}
	s.cards = append(s.cards, entry)
	s.keyBind[key] = struct {
		hash []byte
		card *recordedGalleryCard
	}{hash: append([]byte(nil), digest...), card: entry}
	if sharedReplayKey != "" && s.svc != nil {
		s.svc.mu.Lock()
		s.svc.replays[sharedReplayKey] = fakeGalleryReplay{requestHash: sharedDigestStr, body: []byte("{}")}
		s.svc.mu.Unlock()
	}
	return res, nil
}

func newAgentLibraryGalleryTestHarness(t *testing.T, svc *fakeAgentLibraryGalleryService, authz agentauth.Authorizer) (*App, *gin.Engine, *fakeGalleryCardStore, []byte) {
	t.Helper()

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	cardStore := newFakeGalleryCardStore(svc)

	application := &App{
		logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
		signingKey:          signingKey,
		agentAuth:           authz,
		agentLibraryGallery: svc,
		cliActions:          NewCliActionRegistry(),
		cliConfirmationRoom: func(_ context.Context, auth agentauth.Authorization) (string, error) {
			if auth.RoomID != "" {
				return auth.RoomID, nil
			}
			return "room_direct_1", nil
		},
		cliOwnershipVerifier: func(_ context.Context, _, _, sponsorActorID, _ string) error {
			if sponsorActorID != "actor_sponsor_1" {
				return typedcard.ErrForbidden
			}
			return nil
		},
	}
	application.cliCreateDecision = cardStore.create
	application.registerLibraryGalleryCliActionHandlers()

	engine := gin.New()
	engine.Use(application.rejectURLNULMiddleware())
	mountRouteGroup(engine, routeGroup{
		contract: "teamhub-agent-api",
		paramError: func(c *gin.Context, _ reflect.Type, _ error) {
			application.writeAgentAPIError(c, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "Agent API request parameters are invalid")
		},
		middleware: []gin.HandlerFunc{application.agentAPITarget},
		routes: []contractRoute{
			route(http.MethodGet, "/api/agent/v1/library/gallery", teamhubagentapi.ListAgentLibraryGalleryParams{}, application.listAgentLibraryGallery),
			route(http.MethodPost, "/api/agent/v1/library/gallery/hide", nil, application.hideAgentLibraryGalleryItem),
			route(http.MethodPost, "/api/agent/v1/library/gallery/restore", nil, application.restoreAgentLibraryGalleryItem),
			route(http.MethodPost, "/api/agent/v1/library/gallery/restore-all", nil, application.restoreAllAgentLibraryGalleryItems),
			route(http.MethodPost, "/api/agent/v1/library/gallery/clear", nil, application.clearAgentLibraryGallery),
		},
	})
	return application, engine, cardStore, signingKey
}

func sampleAnotherMeGalleryAuth() agentauth.Authorization {
	return agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:                 "tenant_1",
			AgentID:                  "agent_anotherme_1",
			AgentActorID:             "actor_agent_1",
			AgentType:                "anotherme",
			SponsorActorID:           "actor_sponsor_1",
			UserArtifactOwnerActorID: "actor_sponsor_1",
		},
		SponsorAccountID:           "acct_owner_1",
		UserArtifactOwnerAccountID: "acct_owner_1",
		RoomID:                     "room_direct_1",
		PolicyMode:                 agentcredential.PolicyModeDefault,
	}
}

func sampleGalleryRecords() []*fakeGalleryRecord {
	w1, h1 := 1024, 768
	w2, h2 := 800, 600
	t1 := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 12, 28, 11, 0, 0, 0, time.UTC)
	t3 := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	return []*fakeGalleryRecord{
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_gen_1",
				DocumentID:        "doc_1",
				MessageID:         "msg_1",
				RoomID:            "room_design",
				RoomName:          "Design\u202e\n\x07 /Use\u202ers/alice/.ssh/id_rsa https://storage.example.com/obj?X-Amz-Signature=fixture&X-Amz-Credential=AKIA123456 Studio",
				Filename:          "draft\u2066\t /Users/alice/secret/banner.png sk-\u202e1234567890abcdef1234567890abcdef https://cdn.example.com/a.png?X-Goog-Signature=googfixture",
				MediaType:         "image/png",
				SizeBytes:         204800,
				SHA256:            strings.Repeat("a", 64),
				ImageWidth:        &w1,
				ImageHeight:       &h1,
				Origin:            document.GalleryItemOriginGenerated,
				Author: document.Actor{
					ID:          "actor_agent_1",
					TenantID:    "tenant_1",
					Kind:        "agent",
					DisplayName: "Linger\u202e\r\n /home/alice/token ghp_1234567890abcdefghijklmnopqrstuvwxyz https://storage.example.com/u?X-Amz-Signature=authorfixture",
				},
				CreatedAt: t2,
			},
		},
		{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_up_1",
				DocumentID:        "doc_2",
				MessageID:         "msg_2",
				RoomID:            "room_ops",
				RoomName:          "Ops War Room",
				Filename:          "diagram.webp",
				MediaType:         "image/webp",
				SizeBytes:         81920,
				SHA256:            strings.Repeat("b", 64),
				ImageWidth:        &w2,
				ImageHeight:       &h2,
				Origin:            document.GalleryItemOriginUploaded,
				Author: document.Actor{
					ID:          "actor_sponsor_1",
					TenantID:    "tenant_1",
					Kind:        "human",
					DisplayName: "Alice",
				},
				CreatedAt: t1,
			},
		},
		{
			accountID: "acct_other_2",
			tenantID:  "tenant_2",
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_foreign_1",
				DocumentID:        "doc_foreign",
				MessageID:         "msg_foreign",
				RoomID:            "room_foreign",
				RoomName:          "Foreign Secret Room",
				Filename:          "foreign-secret.png",
				MediaType:         "image/png",
				SizeBytes:         4096,
				SHA256:            strings.Repeat("f", 64),
				Origin:            document.GalleryItemOriginGenerated,
				Author: document.Actor{
					ID:          "actor_foreign",
					TenantID:    "tenant_2",
					Kind:        "human",
					DisplayName: "Bob",
				},
				CreatedAt: t3,
			},
		},
	}
}

func doGalleryHTTP(
	router *gin.Engine,
	method, target, token string,
	rawBody []byte,
	headers map[string]string,
) *httptest.ResponseRecorder {
	var bodyReader io.Reader
	if rawBody != nil {
		bodyReader = bytes.NewReader(rawBody)
	}
	req := httptest.NewRequest(method, target, bodyReader)
	if rawBody != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	return rec
}

func assertGalleryErrorEnvelopeAndNoStore(
	t *testing.T,
	rec *httptest.ResponseRecorder,
	wantStatus int,
	wantCode teamhubagentapi.AgentApiErrorCode,
	label string,
) {
	t.Helper()
	if rec.Code != wantStatus {
		t.Fatalf("%s status=%d want %d; body=%s", label, rec.Code, wantStatus, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("%s Cache-Control=%q want no-store", label, got)
	}
	var env teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("%s decode AgentApiErrorEnvelope: %v (body=%s)", label, err, rec.Body.String())
	}
	if env.Error.Code != wantCode {
		t.Fatalf("%s error.code=%q want %q (body=%s)", label, env.Error.Code, wantCode, rec.Body.String())
	}
	if env.Error.Message == "" || env.Error.RequestId == "" {
		t.Fatalf("%s missing message or request_id in AgentApiErrorEnvelope: %+v", label, env.Error)
	}
}

func TestAgentLibraryGalleryNegativeSecurityMatrix(t *testing.T) {
	t.Parallel()

	legacyToken := "th_agent_" + strings.Repeat("a", 43)

	allRoutes := []struct {
		name   string
		method string
		path   string
		body   string
	}{
		{"list", http.MethodGet, "/api/agent/v1/library/gallery", ""},
		{"hide", http.MethodPost, "/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1"}`},
		{"restore", http.MethodPost, "/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_gen_1"}`},
		{"restore_all", http.MethodPost, "/api/agent/v1/library/gallery/restore-all", `{}`},
		{"clear", http.MethodPost, "/api/agent/v1/library/gallery/clear", `{"origin":"generated"}`},
	}

	// 1. Unauthenticated, human session cookie, and expired Run Token -> 401
	// with Cache-Control: no-store and lowercase unauthenticated Agent error envelope.
	t.Run("unauthenticated_and_human_cookie_401", func(t *testing.T) {
		t.Parallel()
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		for _, rt := range allRoutes {
			var body []byte
			if rt.body != "" {
				body = []byte(rt.body)
			}
			recNoAuth := doGalleryHTTP(router, rt.method, rt.path, "", body, nil)
			assertGalleryErrorEnvelopeAndNoStore(t, recNoAuth, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeUnauthenticated, rt.name+" no-auth")

			recCookie := doGalleryHTTP(router, rt.method, rt.path, "", body, map[string]string{
				"Cookie": "linger_session=human_cookie_123",
			})
			assertGalleryErrorEnvelopeAndNoStore(t, recCookie, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeUnauthenticated, rt.name+" human-cookie")

			recBadRunToken := doGalleryHTTP(router, rt.method, rt.path, agentcredential.RunTokenPrefix+"invalid.sig", body, nil)
			assertGalleryErrorEnvelopeAndNoStore(t, recBadRunToken, http.StatusUnauthorized, teamhubagentapi.AgentApiErrorCodeUnauthenticated, rt.name+" bad-run-token")
		}
		if cards.count() != 0 || svc.hideCalls != 0 || svc.clearCalls != 0 {
			t.Fatalf("unauthenticated probes caused side effects: cards=%d hide=%d clear=%d", cards.count(), svc.hideCalls, svc.clearCalls)
		}
	})

	// 2. General Agent (even sponsor-owned) -> 403 on all 5 routes with no-store.
	t.Run("general_agent_forbidden_403", func(t *testing.T) {
		t.Parallel()
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		genAuth := sampleAnotherMeGalleryAuth()
		genAuth.Principal.AgentType = "general"
		authz := &policyEnforcingGalleryAuthorizer{auth: genAuth}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		for _, rt := range allRoutes {
			var body []byte
			if rt.body != "" {
				body = []byte(rt.body)
			}
			rec := doGalleryHTTP(router, rt.method, rt.path, legacyToken, body, nil)
			assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, "general "+rt.name)
		}
		if cards.count() != 0 {
			t.Fatalf("general agent must never open confirmation cards, got %d", cards.count())
		}
	})

	// 3. Unbound / wrong-owner actor -> 403 on all 5 routes.
	t.Run("unbound_and_wrong_owner_403", func(t *testing.T) {
		t.Parallel()
		cases := []struct {
			name   string
			mutate func(*agentauth.Authorization)
		}{
			{"empty_owner_actor", func(a *agentauth.Authorization) { a.Principal.UserArtifactOwnerActorID = "" }},
			{"mismatched_owner_sponsor", func(a *agentauth.Authorization) { a.Principal.UserArtifactOwnerActorID = "actor_other_2" }},
			{"empty_owner_account", func(a *agentauth.Authorization) { a.UserArtifactOwnerAccountID = "" }},
		}
		for _, tc := range cases {
			svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
			badAuth := sampleAnotherMeGalleryAuth()
			tc.mutate(&badAuth)
			authz := &policyEnforcingGalleryAuthorizer{auth: badAuth}
			_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

			for _, rt := range allRoutes {
				var body []byte
				if rt.body != "" {
					body = []byte(rt.body)
				}
				rec := doGalleryHTTP(router, rt.method, rt.path, legacyToken, body, nil)
				assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, tc.name+"/"+rt.name)
			}
			if cards.count() != 0 {
				t.Fatalf("%s must not open confirmation cards", tc.name)
			}
		}
	})

	// 4. ExternalTaint and TaskContext -> 403 on all 5 routes.
	t.Run("external_taint_and_task_context_403", func(t *testing.T) {
		t.Parallel()
		for _, mode := range []string{"external_taint", "task_context"} {
			svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
			auth := sampleAnotherMeGalleryAuth()
			if mode == "external_taint" {
				auth.ExternalAttribution = agentauth.ExternalAttribution{
					ExternalNonOwner: true,
					AskerDisplayName: "Guest",
				}
			} else {
				auth.ParticipantTaskID = "task_alter_ego_1"
			}
			authz := &policyEnforcingGalleryAuthorizer{auth: auth}
			_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

			for _, rt := range allRoutes {
				var body []byte
				if rt.body != "" {
					body = []byte(rt.body)
				}
				rec := doGalleryHTTP(router, rt.method, rt.path, legacyToken, body, nil)
				assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, mode+"/"+rt.name)
			}
			if cards.count() != 0 {
				t.Fatalf("%s must never open confirmation cards", mode)
			}
		}
	})

	// 5. read_only_sweep (BOTH th_run_* AND legacy th_agent_* tokens):
	// GET /library/gallery -> 200; all 4 write routes (including dry_run) -> 403 & 0 cards.
	t.Run("read_only_sweep_run_and_legacy_tokens", func(t *testing.T) {
		t.Parallel()
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		authz := &policyEnforcingGalleryAuthorizer{
			auth:        sampleAnotherMeGalleryAuth(),
			activeSweep: true,
		}
		_, router, cards, signingKey := newAgentLibraryGalleryTestHarness(t, svc, authz)

		now := time.Now().UTC()
		sweepRunToken, err := agentcredential.SignRunToken(signingKey, agentcredential.RunTokenClaims{
			JTI:                "run_token_gal_sweep_1",
			TenantID:           "tenant_1",
			AgentActorID:       "actor_agent_1",
			AgentID:            "agent_anotherme_1",
			RunID:              "la_run_gal_1",
			ContextKind:        agentcredential.ContextKindLookAround,
			ContextID:          "la_run_gal_1",
			PolicyMode:         agentcredential.PolicyModeReadOnlySweep,
			AssignmentRevision: 1,
			IAT:                now.Unix(),
			EXP:                now.Add(10 * time.Minute).Unix(),
		})
		if err != nil {
			t.Fatal(err)
		}

		for _, tok := range []struct {
			label string
			token string
		}{
			{"th_run_sweep", sweepRunToken},
			{"legacy_th_agent_sweep", legacyToken},
		} {
			listRec := doGalleryHTTP(router, http.MethodGet, "/api/agent/v1/library/gallery", tok.token, nil, nil)
			if listRec.Code != http.StatusOK || listRec.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("%s GET gallery got status=%d cache=%q body=%s", tok.label, listRec.Code, listRec.Header().Get("Cache-Control"), listRec.Body.String())
			}

			for _, w := range []struct {
				path string
				body string
			}{
				{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1"}`},
				{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1","dry_run":true}`},
				{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_gen_1"}`},
				{"/api/agent/v1/library/gallery/restore-all", `{}`},
				{"/api/agent/v1/library/gallery/clear", `{"origin":"all"}`},
				{"/api/agent/v1/library/gallery/clear", `{"origin":"all","dry_run":true}`},
			} {
				rec := doGalleryHTTP(router, http.MethodPost, w.path, tok.token, []byte(w.body), nil)
				assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeOperationForbidden, tok.label+" "+w.path)
			}
		}
		if cards.count() != 0 || svc.hideCalls != 0 || svc.restoreCalls != 0 || svc.restoreAll != 0 || svc.clearCalls != 0 {
			t.Fatalf("read_only_sweep triggered side effects: cards=%d hide=%d restore=%d restoreAll=%d clear=%d",
				cards.count(), svc.hideCalls, svc.restoreCalls, svc.restoreAll, svc.clearCalls)
		}
	})

	// 6. Cross-tenant & non-raster PDF fail-closed 404 (consistent across dry-run and apply).
	t.Run("cross_tenant_and_non_raster_pdf_404", func(t *testing.T) {
		t.Parallel()
		records := append(sampleGalleryRecords(), &fakeGalleryRecord{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			nonRaster: true,
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_pdf_1",
				DocumentID:        "doc_pdf_1",
				MessageID:         "msg_pdf_1",
				RoomID:            "room_design",
				RoomName:          "Design Studio",
				Filename:          "report.pdf",
				MediaType:         "application/pdf",
			},
		})
		svc := newFakeAgentLibraryGalleryService(records...)
		authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		listRec := doGalleryHTTP(router, http.MethodGet, "/api/agent/v1/library/gallery?room_id=room_foreign", legacyToken, nil, nil)
		if listRec.Code != http.StatusOK {
			t.Fatalf("list foreign room got %d, want 200; body=%s", listRec.Code, listRec.Body.String())
		}
		if strings.Contains(listRec.Body.String(), "doc_ver_foreign_1") || strings.Contains(listRec.Body.String(), "Foreign Secret Room") {
			t.Fatalf("cross-tenant item leaked in list response: %s", listRec.Body.String())
		}
		if strings.Contains(listRec.Body.String(), `"items":null`) || strings.Contains(listRec.Body.String(), `"rooms":null`) {
			t.Fatalf("empty slices must serialize as [], not null: %s", listRec.Body.String())
		}

		for _, tc := range []struct {
			path string
			body string
		}{
			{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_foreign_1"}`},
			{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_foreign_1","dry_run":true}`},
			{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_foreign_1"}`},
			{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_foreign_1","dry_run":true}`},
			{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_pdf_1"}`},
			{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_pdf_1","dry_run":true}`},
			{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_pdf_1"}`},
			{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_pdf_1","dry_run":true}`},
		} {
			rec := doGalleryHTTP(router, http.MethodPost, tc.path, legacyToken, []byte(tc.body), nil)
			assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusNotFound, teamhubagentapi.AgentApiErrorCodeNotFound, tc.path+" "+tc.body)
		}

		clearRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"room_id":"room_foreign"}`), nil)
		assertGalleryErrorEnvelopeAndNoStore(t, clearRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "clear foreign room")
		if cards.count() != 0 {
			t.Fatalf("clear foreign room must not create confirmation card, got %d", cards.count())
		}
	})

	// 7. Strict input validation including JSON null bodies, explicit null fields,
	// parameter-binding errors, and context header errors -> 400 invalid_request + no-store.
	t.Run("input_validation_and_null_rejection_400", func(t *testing.T) {
		t.Parallel()
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		badGets := []struct {
			target  string
			headers map[string]string
		}{
			{"/api/agent/v1/library/gallery?origin=invalid", nil},
			{"/api/agent/v1/library/gallery?origin=all&origin=generated", nil},
			{"/api/agent/v1/library/gallery?origin=", nil},
			{"/api/agent/v1/library/gallery?limit=0", nil},
			{"/api/agent/v1/library/gallery?limit=101", nil},
			{"/api/agent/v1/library/gallery?limit=abc", nil},
			{"/api/agent/v1/library/gallery?hidden_only=maybe", nil},
			{"/api/agent/v1/library/gallery?room_id=", nil},
			{"/api/agent/v1/library/gallery?room_id=bad%20id", nil},
			{"/api/agent/v1/library/gallery?q=" + strings.Repeat("x", 201), nil},
			{"/api/agent/v1/library/gallery?q=hello%00world", nil},
			{"/api/agent/v1/library/gallery?cursor=", nil},
			{"/api/agent/v1/library/gallery", map[string]string{"X-TeamHub-Context-Kind": "bogus", "X-TeamHub-Context-Id": "id_1"}},
			{"/api/agent/v1/library/gallery", map[string]string{"X-TeamHub-Run-Id": "bad run id"}},
		}
		for _, tc := range badGets {
			rec := doGalleryHTTP(router, http.MethodGet, tc.target, legacyToken, nil, tc.headers)
			assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, "GET "+tc.target)
		}

		badPosts := []struct {
			name    string
			path    string
			body    string
			headers map[string]string
		}{
			{"invalid_json", "/api/agent/v1/library/gallery/hide", `{not-json`, nil},
			{"null_body_hide", "/api/agent/v1/library/gallery/hide", `null`, nil},
			{"null_body_restore", "/api/agent/v1/library/gallery/restore", `null`, nil},
			{"null_body_restore_all", "/api/agent/v1/library/gallery/restore-all", `null`, nil},
			{"null_body_clear", "/api/agent/v1/library/gallery/clear", `null`, nil},
			{"array_body_restore_all", "/api/agent/v1/library/gallery/restore-all", `[]`, nil},
			{"empty_body_clear", "/api/agent/v1/library/gallery/clear", ``, nil},
			{"explicit_null_doc_ver_hide", "/api/agent/v1/library/gallery/hide", `{"document_version_id":null}`, nil},
			{"explicit_null_dry_run_hide", "/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1","dry_run":null}`, nil},
			{"explicit_null_expected_version_restore", "/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_gen_1","expected_state_version":null}`, nil},
			{"explicit_null_operation_id_restore_all", "/api/agent/v1/library/gallery/restore-all", `{"operation_id":null}`, nil},
			{"explicit_null_origin_clear", "/api/agent/v1/library/gallery/clear", `{"origin":null}`, nil},
			{"explicit_null_room_id_clear", "/api/agent/v1/library/gallery/clear", `{"room_id":null}`, nil},
			{"explicit_null_dry_run_clear", "/api/agent/v1/library/gallery/clear", `{"dry_run":null}`, nil},
			{"explicit_null_expected_version_clear", "/api/agent/v1/library/gallery/clear", `{"expected_state_version":null}`, nil},
			{"explicit_null_rationale_clear", "/api/agent/v1/library/gallery/clear", `{"rationale":null}`, nil},
			{"case_mismatch_dry_run_hide", "/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1","dry_run":true,"DRY_RUN":false}`, nil},
			{"case_mismatch_dry_run_restore", "/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_gen_1","DRY_RUN":false}`, nil},
			{"case_mismatch_origin_clear", "/api/agent/v1/library/gallery/clear", `{"Origin":"generated"}`, nil},
			{"dup_null_then_false_hide", "/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1","dry_run":null,"dry_run":false}`, nil},
			{"dup_null_then_false_restore", "/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_gen_1","dry_run":null,"dry_run":false}`, nil},
			{"dup_null_then_false_restore_all", "/api/agent/v1/library/gallery/restore-all", `{"dry_run":null,"dry_run":false}`, nil},
			{"dup_null_then_false_clear", "/api/agent/v1/library/gallery/clear", `{"dry_run":null,"dry_run":false}`, nil},
			{"dup_origin_clear", "/api/agent/v1/library/gallery/clear", `{"origin":"generated","origin":"uploaded"}`, nil},
			{"dup_null_room_id_clear", "/api/agent/v1/library/gallery/clear", `{"room_id":null,"room_id":"room_design"}`, nil},
			{"trailing_json_object", "/api/agent/v1/library/gallery/restore-all", `{}{}`, nil},
			{"unknown_field_tenant_id", "/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1","tenant_id":"tenant_2"}`, nil},
			{"unknown_field_account_id", "/api/agent/v1/library/gallery/clear", `{"account_id":"acct_2"}`, nil},
			{"execution_claim", "/api/agent/v1/library/gallery/restore-all", `{"execution_run_id":"run_spoof"}`, nil},
			{"nul_escape_body", "/api/agent/v1/library/gallery/clear", `{"rationale":"bad\u0000text"}`, nil},
			{"empty_doc_ver", "/api/agent/v1/library/gallery/hide", `{"document_version_id":""}`, nil},
			{"invalid_doc_ver_chars", "/api/agent/v1/library/gallery/restore", `{"document_version_id":"../etc/passwd"}`, nil},
			{"oversized_doc_ver", "/api/agent/v1/library/gallery/hide", `{"document_version_id":"` + strings.Repeat("a", 65) + `"}`, nil},
			{"invalid_origin_clear", "/api/agent/v1/library/gallery/clear", `{"origin":"bogus"}`, nil},
			{"empty_room_clear", "/api/agent/v1/library/gallery/clear", `{"room_id":""}`, nil},
			{"oversized_rationale", "/api/agent/v1/library/gallery/clear", `{"rationale":"` + strings.Repeat("r", 241) + `"}`, nil},
			{"conflict_op_id_hide", "/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_gen_1","operation_id":"op_body"}`, map[string]string{"X-TeamHub-Operation-Id": "op_header"}},
			{"conflict_idem_restore", "/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_gen_1","operation_id":"op_body"}`, map[string]string{"Idempotency-Key": "op_header"}},
			{"conflict_op_id_restore_all", "/api/agent/v1/library/gallery/restore-all", `{"operation_id":"op_body"}`, map[string]string{"X-TeamHub-Operation-Id": "op_header"}},
			{"conflict_op_id_clear", "/api/agent/v1/library/gallery/clear", `{"origin":"all","operation_id":"op_body"}`, map[string]string{"X-TeamHub-Operation-Id": "op_header"}},
			{"bad_op_id_header", "/api/agent/v1/library/gallery/restore-all", `{}`, map[string]string{"X-TeamHub-Operation-Id": "bad/op id"}},
		}
		for _, tc := range badPosts {
			rec := doGalleryHTTP(router, http.MethodPost, tc.path, legacyToken, []byte(tc.body), tc.headers)
			assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusBadRequest, teamhubagentapi.AgentApiErrorCodeInvalidRequest, tc.name)
		}
		if cards.count() != 0 || svc.hideCalls != 0 || svc.restoreCalls != 0 || svc.restoreAll != 0 || svc.clearCalls != 0 {
			t.Fatalf("invalid/null requests caused side effects: cards=%d hide=%d restore=%d restoreAll=%d clear=%d",
				cards.count(), svc.hideCalls, svc.restoreCalls, svc.restoreAll, svc.clearCalls)
		}
	})
}

func TestAgentLibraryGallerySanitizationControlBidiSecretsAndNonNullArrays(t *testing.T) {
	t.Parallel()

	legacyToken := "th_agent_" + strings.Repeat("c", 43)
	svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
	authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
	_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

	rec := doGalleryHTTP(router, http.MethodGet, "/api/agent/v1/library/gallery", legacyToken, nil, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET gallery got %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q, want no-store", got)
	}
	raw := rec.Body.String()
	for _, forbidden := range []string{
		"/Users/alice",
		"/home/alice",
		"sk-1234567890abcdef",
		"ghp_1234567890",
		"X-Amz-Signature",
		"X-Amz-Credential",
		"X-Goog-Signature",
		"AKIA123456",
		"fixture",
		"googfixture",
		"authorfixture",
		"acct_owner_1",
		"account_id",
		"doc_ver_foreign_1",
		"\u202e",
		"\u2066",
		"\x07",
		"\\u0007",
		"\\u202e",
		"\\u2066",
	} {
		if strings.Contains(raw, forbidden) {
			t.Fatalf("gallery list response leaked forbidden token %q: %s", forbidden, raw)
		}
	}

	var resp teamhubagentapi.AgentLibraryGalleryListResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode gallery list response: %v", err)
	}
	if resp.TotalCount != 2 || len(resp.Items) != 2 || len(resp.Rooms) != 2 {
		t.Fatalf("unexpected counts: total=%d items=%d rooms=%d", resp.TotalCount, len(resp.Items), len(resp.Rooms))
	}
	for _, item := range resp.Items {
		if strings.ContainsAny(item.RoomName+item.Filename+item.Author.DisplayName, "\n\r\t\x07\u202e\u2066") {
			t.Fatalf("item retained control/bidi chars: %+v", item)
		}
	}

	// Confirmation card rationale MUST also strip control/bidi chars AND redact secrets/paths/signed URLs,
	// including signed URLs with internal parentheses and 240-char rationales starting with two short home paths.
	clearBody, _ := json.Marshal(map[string]any{
		"origin":    "generated",
		"rationale": "Clean\u202e\n\x07 /Users/alice/.ssh/id_rsa key sk-\u202e1234567890abcdef1234567890abcdef ghp_1234567890abcdefghijklmnopqrstuvwxyz https://storage.example.com/obj?X-Amz-\u202eSignature=fixture&X-Amz-Credential=AKIA999",
	})
	clearRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearBody, nil)
	if clearRec.Code != http.StatusOK || cards.count() != 1 {
		t.Fatalf("clear card creation failed: status=%d cards=%d body=%s", clearRec.Code, cards.count(), clearRec.Body.String())
	}
	rationale := cards.cardAt(0).command.CliActionConfirmation.View.AgentRationale
	for _, forbidden := range []string{"/Users/alice", ".ssh", "sk-1234567890abcdef", "ghp_1234567890", "X-Amz-Signature", "X-Amz-Credential", "AKIA999", "fixture", "\u202e", "\n", "\x07"} {
		if strings.Contains(rationale, forbidden) {
			t.Fatalf("confirmation card rationale leaked %q: %q", forbidden, rationale)
		}
	}

	// Signed URL containing parentheses in room_name and in a 240-char path-prefixed rationale,
	// plus Markdown-link boundary preservation and whole-key non-secret param preservation.
	const signedParenURL = "https://blob.example.test/images/photo(1).png?sv=2024&sig=sample"
	svc.mu.Lock()
	svc.records["doc_ver_gen_1"].item.RoomName = "[doc](" + signedParenURL + ")\u2014NOT approved [b](https://example.com/ok)"
	svc.records["doc_ver_up_1"].item.RoomName = "https://example.com/photo(1).png?show-token=false"
	svc.mu.Unlock()
	parenListRec := doGalleryHTTP(router, http.MethodGet, "/api/agent/v1/library/gallery", legacyToken, nil, nil)
	if parenListRec.Code != http.StatusOK {
		t.Fatalf("GET gallery with paren signed URL got %d, want 200", parenListRec.Code)
	}
	for _, forbidden := range []string{"blob.example.test", "sv=2024", "sig=", "sample"} {
		if strings.Contains(parenListRec.Body.String(), forbidden) {
			t.Fatalf("gallery list leaked paren signed URL fragment %q: %s", forbidden, parenListRec.Body.String())
		}
	}
	var parenListResp teamhubagentapi.AgentLibraryGalleryListResponse
	if err := json.Unmarshal(parenListRec.Body.Bytes(), &parenListResp); err != nil {
		t.Fatalf("decode paren list response: %v", err)
	}
	roomNamesByID := make(map[string]string, len(parenListResp.Items))
	for _, item := range parenListResp.Items {
		roomNamesByID[item.DocumentVersionId] = item.RoomName
	}
	if got, want := roomNamesByID["doc_ver_gen_1"], "[doc]([REDACTED_URL])\u2014NOT approved [b](https://example.com/ok)"; got != want {
		t.Fatalf("gallery list room_name boundary mismatch: got %q want %q", got, want)
	}
	if got, want := roomNamesByID["doc_ver_up_1"], "https://example.com/photo(1).png?show-token=false"; got != want {
		t.Fatalf("gallery list unsigned show-token URL altered: got %q want %q", got, want)
	}
	const twoShortPaths = "/Users/a/1 /Users/a/2 "
	padLen := 240 - len(twoShortPaths) - len(signedParenURL) - 1
	longParenRationale := twoShortPaths + strings.Repeat("p", padLen) + " " + signedParenURL
	clearParenBody, _ := json.Marshal(map[string]any{
		"origin":    "uploaded",
		"rationale": longParenRationale,
	})
	clearParenRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearParenBody, nil)
	if clearParenRec.Code != http.StatusOK || cards.count() != 2 {
		t.Fatalf("clear paren rationale card creation failed: status=%d cards=%d body=%s", clearParenRec.Code, cards.count(), clearParenRec.Body.String())
	}
	parenCardRationale := cards.cardAt(1).command.CliActionConfirmation.View.AgentRationale
	for _, forbidden := range []string{"/Users/a/1", "/Users/a/2", "blob.example.test", "photo(1)", "sv=2024", "sig=", "sample"} {
		if strings.Contains(parenCardRationale, forbidden) {
			t.Fatalf("240-char path-prefixed confirmation rationale leaked %q: %q", forbidden, parenCardRationale)
		}
	}

	// Confirmation card rationale preserves Markdown boundary text after signed URL (e.g., )—NOT approved),
	// redacts punctuation/NBSP-delimited signed params, and preserves unsigned compound parameter names.
	clearBoundaryBody, _ := json.Marshal(map[string]any{
		"origin":    "all",
		"rationale": "[doc](https://blob.example.test/photo.png?sig=sample)\u2014NOT approved [b](https://example.com/photo(1).png?show-token=false) sig=sample,token=secret (sig=sample) `X-Goog-Signature=googfixture` note\u00a0X-Amz-Signature=fixture my_sig=1",
	})
	clearBoundaryRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearBoundaryBody, nil)
	if clearBoundaryRec.Code != http.StatusOK || cards.count() != 3 {
		t.Fatalf("clear boundary rationale card creation failed: status=%d cards=%d body=%s", clearBoundaryRec.Code, cards.count(), clearBoundaryRec.Body.String())
	}
	wantBoundaryRationale := "[doc]([REDACTED_URL])\u2014NOT approved [b](https://example.com/photo(1).png?show-token=false) [REDACTED],[REDACTED] ([REDACTED]) `[REDACTED]` note [REDACTED] my_sig=1"
	if got := cards.cardAt(2).command.CliActionConfirmation.View.AgentRationale; got != wantBoundaryRationale {
		t.Fatalf("confirmation card boundary rationale mismatch: got %q want %q", got, wantBoundaryRationale)
	}

	// Confirmation card rationale redacts ALL wrapped value forms (backtick, braces, quotes, parens,
	// brackets, angles, unclosed wrappers) and Unicode/ASCII whitespace around '=' while preserving compound keys.
	clearWrappedBody, _ := json.Marshal(map[string]any{
		"origin":    "all",
		"room_id":   svc.records["doc_ver_gen_1"].item.RoomID,
		"rationale": "token=`fixture` sig={fixture} sig=\"fixture\" sig='fixture' sig=(fixture) sig=[fixture] sig=<fixture> token=`fixture sig={fixture sig=\u2028fixture sig=\u2029fixture sig=\nfixture show-token=false",
	})
	clearWrappedRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearWrappedBody, nil)
	if clearWrappedRec.Code != http.StatusOK || cards.count() != 4 {
		t.Fatalf("clear wrapped rationale card creation failed: status=%d cards=%d body=%s", clearWrappedRec.Code, cards.count(), clearWrappedRec.Body.String())
	}
	wantWrappedRationale := "[REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] show-token=false"
	if got := cards.cardAt(3).command.CliActionConfirmation.View.AgentRationale; got != wantWrappedRationale {
		t.Fatalf("confirmation card wrapped rationale mismatch: got %q want %q", got, wantWrappedRationale)
	}

	// Gallery list also redacts Unicode line-separator/newline whitespace around '=', empty assignments
	// followed by a quoted/wrapped secret, 3-element contiguous chains, padded Base64 sig=sig=, and closing quotes.
	svc.mu.Lock()
	svc.records["doc_ver_gen_1"].item.RoomName = "sig=sig=token=\"fixture\" sig=sig=token={fixture} sig=sig=token= \"fixture\" sig=sig= sig=sig=,ok sig=sig= token=\"fixture\" sig=\u2028sig=sig="
	svc.records["doc_ver_up_1"].item.RoomName = "sig=\"left fixture token=\". sig=\"left fixture token=\"\u2014NOT approved (sig=\"left fixture token=\")"
	svc.mu.Unlock()
	wsListRec := doGalleryHTTP(router, http.MethodGet, "/api/agent/v1/library/gallery", legacyToken, nil, nil)
	if wsListRec.Code != http.StatusOK {
		t.Fatalf("GET gallery with whitespace-separated signed params got %d, want 200", wsListRec.Code)
	}
	if strings.Contains(wsListRec.Body.String(), "fixture") || strings.Contains(wsListRec.Body.String(), "sig=sig= ") {
		t.Fatalf("gallery list leaked chained or quoted signed param: %s", wsListRec.Body.String())
	}
	var wsListResp teamhubagentapi.AgentLibraryGalleryListResponse
	if err := json.Unmarshal(wsListRec.Body.Bytes(), &wsListResp); err != nil {
		t.Fatalf("decode ws list response: %v", err)
	}
	for _, item := range wsListResp.Items {
		if item.DocumentVersionId == "doc_ver_gen_1" {
			wantGen := "sig=sig=[REDACTED] sig=sig=[REDACTED] sig=sig=[REDACTED] [REDACTED] [REDACTED],ok [REDACTED] [REDACTED] sig= [REDACTED]"
			if item.RoomName != wantGen {
				t.Fatalf("gallery list chained room_name = %q, want %q", item.RoomName, wantGen)
			}
		}
		if item.DocumentVersionId == "doc_ver_up_1" && item.RoomName != "[REDACTED]. [REDACTED]\u2014NOT approved ([REDACTED])" {
			t.Fatalf("gallery list closing-quote room_name = %q, want %q", item.RoomName, "[REDACTED]. [REDACTED]\u2014NOT approved ([REDACTED])")
		}
	}

	// Confirmation card rationale handles 3-element contiguous chains, sig=sig=, empty assignments before
	// quoted secrets, and closing quotes after 'token=' before punctuation/em-dash.
	clearEdgeBody, _ := json.Marshal(map[string]any{
		"origin":    "uploaded",
		"room_id":   svc.records["doc_ver_up_1"].item.RoomID,
		"rationale": "sig=sig=token=\"fixture\" sig=sig=token={fixture} sig=sig=token= \"fixture\" sig=sig= sig=sig=,ok sig=sig= token=\"fixture\" sig=\u2028token=\"fixture\" sig=\u2028sig=sig= sig=\"left fixture token=\"\u2014NOT approved",
	})
	clearEdgeRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearEdgeBody, nil)
	if clearEdgeRec.Code != http.StatusOK || cards.count() != 5 {
		t.Fatalf("clear edge rationale card creation failed: status=%d cards=%d body=%s", clearEdgeRec.Code, cards.count(), clearEdgeRec.Body.String())
	}
	wantEdgeRationale := "sig=sig=[REDACTED] sig=sig=[REDACTED] sig=sig=[REDACTED] [REDACTED] [REDACTED],ok [REDACTED] [REDACTED] sig= [REDACTED] sig= [REDACTED] [REDACTED]\u2014NOT approved"
	if got := cards.cardAt(4).command.CliActionConfirmation.View.AgentRationale; got != wantEdgeRationale {
		t.Fatalf("confirmation card edge rationale mismatch: got %q want %q", got, wantEdgeRationale)
	}

	// Empty gallery serializes [] for items and rooms (never JSON null).
	emptySvc := newFakeAgentLibraryGalleryService()
	_, emptyRouter, _, _ := newAgentLibraryGalleryTestHarness(t, emptySvc, authz)
	emptyRec := doGalleryHTTP(emptyRouter, http.MethodGet, "/api/agent/v1/library/gallery", legacyToken, nil, nil)
	if emptyRec.Code != http.StatusOK {
		t.Fatalf("empty GET gallery got %d, want 200", emptyRec.Code)
	}
	if !strings.Contains(emptyRec.Body.String(), `"items":[]`) || !strings.Contains(emptyRec.Body.String(), `"rooms":[]`) {
		t.Fatalf("empty gallery must serialize [] arrays: %s", emptyRec.Body.String())
	}
}

func TestAgentLibraryGalleryOlderItemSwapAndTierBIdempotency(t *testing.T) {
	t.Parallel()

	legacyToken := "th_agent_" + strings.Repeat("e", 43)
	tOldA := time.Date(2026, 12, 28, 9, 0, 0, 0, time.UTC)
	tOldB := time.Date(2026, 12, 28, 9, 30, 0, 0, time.UTC)
	tNewest := time.Date(2026, 12, 28, 12, 0, 0, 0, time.UTC)
	svc := newFakeAgentLibraryGalleryService(
		&fakeGalleryRecord{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_newest",
				DocumentID:        "doc_newest",
				MessageID:         "msg_newest",
				RoomID:            "room_1",
				RoomName:          "Studio",
				Filename:          "newest.png",
				MediaType:         "image/png",
				Origin:            document.GalleryItemOriginGenerated,
				CreatedAt:         tNewest,
			},
		},
		&fakeGalleryRecord{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_old_a",
				DocumentID:        "doc_old_a",
				MessageID:         "msg_old_a",
				RoomID:            "room_1",
				RoomName:          "Studio",
				Filename:          "old-a.png",
				MediaType:         "image/png",
				Origin:            document.GalleryItemOriginGenerated,
				CreatedAt:         tOldA,
			},
		},
		&fakeGalleryRecord{
			accountID: "acct_owner_1",
			tenantID:  "tenant_1",
			hidden:    true,
			item: document.GalleryItem{
				DocumentVersionID: "doc_ver_old_b",
				DocumentID:        "doc_old_b",
				MessageID:         "msg_old_b",
				RoomID:            "room_1",
				RoomName:          "Studio",
				Filename:          "old-b.png",
				MediaType:         "image/png",
				Origin:            document.GalleryItemOriginGenerated,
				CreatedAt:         tOldB,
			},
		},
	)
	authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
	_, router, _, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

	// Plan clear & restore-all before swap.
	clearDry1 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"all","dry_run":true}`), nil)
	var clearPlan1 teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(clearDry1.Body.Bytes(), &clearPlan1); err != nil {
		t.Fatal(err)
	}
	raDry1 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, []byte(`{"dry_run":true}`), nil)
	var raPlan1 teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(raDry1.Body.Bytes(), &raPlan1); err != nil {
		t.Fatal(err)
	}

	// Swap older visible image (doc_ver_old_a) with older hidden image (doc_ver_old_b).
	// Count (2 visible, 1 hidden) and newest visible item (doc_ver_newest) stay identical!
	svc.mu.Lock()
	svc.records["doc_ver_old_a"].hidden = true
	svc.records["doc_ver_old_b"].hidden = false
	svc.mu.Unlock()

	clearDry2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"all","dry_run":true}`), nil)
	var clearPlan2 teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(clearDry2.Body.Bytes(), &clearPlan2); err != nil {
		t.Fatal(err)
	}
	if clearPlan1.ExpectedStateVersion == clearPlan2.ExpectedStateVersion {
		t.Fatalf("clear version did not change on older-item swap: %s", clearPlan1.ExpectedStateVersion)
	}
	staleClearBody, _ := json.Marshal(map[string]any{"origin": "all", "expected_state_version": clearPlan1.ExpectedStateVersion})
	staleClearRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, staleClearBody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, staleClearRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "stale clear after older-item swap")

	staleRABody, _ := json.Marshal(map[string]any{"expected_state_version": raPlan1.ExpectedStateVersion})
	staleRARec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, staleRABody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, staleRARec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "stale restore-all after older-item swap")

	// Tier B no-op plan drift: plan hide while doc_ver_old_a is already hidden,
	// then restore it concurrently; applying stale no-op version MUST fail 409 without hiding.
	noopHideDry := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/hide", legacyToken, []byte(`{"document_version_id":"doc_ver_old_a","dry_run":true}`), nil)
	var noopHidePlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(noopHideDry.Body.Bytes(), &noopHidePlan); err != nil {
		t.Fatal(err)
	}
	if noopHidePlan.AffectedCount != 0 {
		t.Fatalf("expected no-op hide plan affected_count=0, got %d", noopHidePlan.AffectedCount)
	}
	svc.mu.Lock()
	svc.records["doc_ver_old_a"].hidden = false
	svc.mu.Unlock()
	staleHideBody, _ := json.Marshal(map[string]any{
		"document_version_id":    "doc_ver_old_a",
		"expected_state_version": noopHidePlan.ExpectedStateVersion,
	})
	staleHideRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/hide", legacyToken, staleHideBody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, staleHideRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "stale no-op hide plan")
	if svc.records["doc_ver_old_a"].hidden {
		t.Fatal("stale no-op hide plan must not hide item after concurrent restore")
	}

	// Tier B transactional idempotency:
	// 1. restore with op_restore_idem returns restored=true, and retry with same op returns restored=true (not false).
	svc.mu.Lock()
	svc.records["doc_ver_old_a"].hidden = true
	svc.mu.Unlock()
	restoreBody := []byte(`{"document_version_id":"doc_ver_old_a","operation_id":"op_restore_idem"}`)
	r1 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, restoreBody, nil)
	r2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, restoreBody, nil)
	var res1, res2 teamhubagentapi.AgentLibraryGalleryRestoreResult
	if err := json.Unmarshal(r1.Body.Bytes(), &res1); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(r2.Body.Bytes(), &res2); err != nil {
		t.Fatal(err)
	}
	if !res1.Restored || !res2.Restored {
		t.Fatalf("restore idempotency replay flipped restored flag: first=%+v second=%+v", res1, res2)
	}
	// Reusing op_restore_idem with different target fails 409 idempotency_conflict without mutating.
	conflictRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, []byte(`{"document_version_id":"doc_ver_old_b","operation_id":"op_restore_idem"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, conflictRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "restore idempotency conflict")

	// 2. restore-all retry with same op_id replays original count and does NOT restore newly hidden items.
	svc.mu.Lock()
	svc.records["doc_ver_old_a"].hidden = true
	svc.records["doc_ver_old_b"].hidden = true
	svc.mu.Unlock()
	raBody := []byte(`{"operation_id":"op_ra_idem"}`)
	ra1 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, raBody, nil)
	var raRes1 teamhubagentapi.AgentLibraryGalleryRestoreAllResult
	if err := json.Unmarshal(ra1.Body.Bytes(), &raRes1); err != nil || raRes1.RestoredCount != 2 {
		t.Fatalf("first restore-all got status=%d res=%+v err=%v", ra1.Code, raRes1, err)
	}
	// Hide another image after first restore-all, then retry with the same operation_id.
	svc.mu.Lock()
	svc.records["doc_ver_newest"].hidden = true
	svc.mu.Unlock()
	ra2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, raBody, nil)
	var raRes2 teamhubagentapi.AgentLibraryGalleryRestoreAllResult
	if err := json.Unmarshal(ra2.Body.Bytes(), &raRes2); err != nil || raRes2.RestoredCount != 2 {
		t.Fatalf("replayed restore-all got status=%d res=%+v err=%v want 2", ra2.Code, raRes2, err)
	}
	if !svc.records["doc_ver_newest"].hidden {
		t.Fatal("replayed restore-all must not restore newly hidden item")
	}
}

func TestAgentLibraryGalleryTierCLifecycleTOCTOUReplayAndRestoreFlow(t *testing.T) {
	t.Parallel()

	legacyToken := "th_agent_" + strings.Repeat("d", 43)
	svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
	authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
	application, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

	// 1. Empty scope on clear: dry_run returns 200 plan with affected_count=0 (no card);
	// real clear fails closed with 409 (no card).
	emptyDryRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"room_id":"room_empty","dry_run":true}`), nil)
	if emptyDryRec.Code != http.StatusOK || emptyDryRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("empty clear dry_run got status=%d cache=%q body=%s", emptyDryRec.Code, emptyDryRec.Header().Get("Cache-Control"), emptyDryRec.Body.String())
	}
	var emptyPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(emptyDryRec.Body.Bytes(), &emptyPlan); err != nil {
		t.Fatalf("decode empty clear plan: %v", err)
	}
	if !emptyPlan.DryRun || emptyPlan.AffectedCount != 0 || emptyPlan.Tier != teamhubagentapi.AgentDryRunTierC || !emptyPlan.RequiresConfirmation {
		t.Fatalf("unexpected empty clear plan: %+v", emptyPlan)
	}
	emptyApplyRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"room_id":"room_empty"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, emptyApplyRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "empty clear apply")
	if cards.count() != 0 {
		t.Fatalf("empty clear must not create confirmation cards, got %d", cards.count())
	}

	// 2. Non-empty scope dry_run returns deterministic galv1: state version and 0 cards.
	dryRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"generated","dry_run":true}`), nil)
	if dryRec.Code != http.StatusOK {
		t.Fatalf("clear dry_run got %d, want 200; body=%s", dryRec.Code, dryRec.Body.String())
	}
	var clearPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(dryRec.Body.Bytes(), &clearPlan); err != nil {
		t.Fatalf("decode clear plan: %v", err)
	}
	if !clearPlan.DryRun || clearPlan.Action != "gallery_clear" || clearPlan.AffectedCount != 1 || !strings.HasPrefix(clearPlan.ExpectedStateVersion, "galv1:") {
		t.Fatalf("unexpected clear plan: %+v", clearPlan)
	}
	if cards.count() != 0 {
		t.Fatalf("dry_run must not create confirmation cards, got %d", cards.count())
	}

	// 3. Stale expected_state_version fails closed with 409 and creates 0 cards.
	staleRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"generated","expected_state_version":"galv1:00000000000000000000000000000000"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, staleRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeVersionConflict, "stale clear")
	if cards.count() != 0 {
		t.Fatalf("stale clear must not create confirmation cards, got %d", cards.count())
	}

	// 4. Valid clear opens a pending confirmation card with RiskFlags == nil and action_code == gallery.clear.
	clearBody, _ := json.Marshal(map[string]any{
		"origin":                 "generated",
		"expected_state_version": clearPlan.ExpectedStateVersion,
		"rationale":              "Declutter generated drafts",
		"operation_id":           "op_gal_clear_1",
	})
	rec1 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_gal_clear_1",
	})
	if rec1.Code != http.StatusOK || rec1.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("clear apply got status=%d cache=%q body=%s", rec1.Code, rec1.Header().Get("Cache-Control"), rec1.Body.String())
	}
	var receipt1 CliPendingConfirmationResponse
	if err := json.Unmarshal(rec1.Body.Bytes(), &receipt1); err != nil {
		t.Fatalf("decode receipt1: %v", err)
	}
	if receipt1.Status != "pending_confirmation" || receipt1.ActionCode != "gallery.clear" || receipt1.ApprovalRequestID == "" {
		t.Fatalf("unexpected confirmation receipt: %+v", receipt1)
	}
	if cards.count() != 1 {
		t.Fatalf("expected 1 confirmation card, got %d", cards.count())
	}
	cardCmd := cards.cardAt(0).command.CliActionConfirmation
	if cardCmd == nil || cardCmd.View.RiskFlags != nil || cardCmd.Request.ExpectedStateVersion != clearPlan.ExpectedStateVersion {
		t.Fatalf("unexpected card command: %+v", cardCmd)
	}

	// 5. Same operation_id reuses pending card; same operation_id with changed scope -> 409 idempotency_conflict;
	// second operation_id reuses pending card AND persists its binding so later changed scope -> 409 idempotency_conflict.
	rec2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_gal_clear_1",
	})
	var receipt2 CliPendingConfirmationResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &receipt2); err != nil || receipt2.ApprovalRequestID != receipt1.ApprovalRequestID || cards.count() != 1 {
		t.Fatalf("duplicate operation_id should reuse pending card: status=%d r2=%+v count=%d", rec2.Code, receipt2, cards.count())
	}
	changedScopeBody, _ := json.Marshal(map[string]any{
		"origin":       "all",
		"operation_id": "op_gal_clear_1",
	})
	changedRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, changedScopeBody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, changedRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "changed scope same op_id")

	secondOpBody, _ := json.Marshal(map[string]any{
		"origin":                 "generated",
		"expected_state_version": clearPlan.ExpectedStateVersion,
		"rationale":              "Declutter generated drafts",
		"operation_id":           "op_gal_clear_2",
	})
	recSecondOp := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, secondOpBody, nil)
	var receiptSecondOp CliPendingConfirmationResponse
	if err := json.Unmarshal(recSecondOp.Body.Bytes(), &receiptSecondOp); err != nil || receiptSecondOp.ApprovalRequestID != receipt1.ApprovalRequestID || cards.count() != 1 {
		t.Fatalf("second operation_id should reuse pending card: status=%d r=%+v count=%d", recSecondOp.Code, receiptSecondOp, cards.count())
	}
	secondOpChangedRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"all","operation_id":"op_gal_clear_2"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, secondOpChangedRec, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "second op_id persisted and conflicts on scope change")

	// 6. Denied or expired confirmation card MUST NOT replay as pending_confirmation (409 conflict).
	cards.setStatus(receipt1.ApprovalRequestID, "denied")
	deniedReplay1 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearBody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, deniedReplay1, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeConflict, "denied card replay op_1")
	deniedReplay2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, secondOpBody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, deniedReplay2, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeConflict, "denied card replay op_2")

	// Fresh operation_id after denial creates a new pending card; advancing clock past expiry returns 409 conflict.
	freshOpBody, _ := json.Marshal(map[string]any{
		"origin":                 "generated",
		"expected_state_version": clearPlan.ExpectedStateVersion,
		"operation_id":           "op_gal_clear_3",
	})
	freshRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, freshOpBody, nil)
	if freshRec.Code != http.StatusOK || cards.count() != 2 {
		t.Fatalf("fresh op after denial failed: status=%d cards=%d body=%s", freshRec.Code, cards.count(), freshRec.Body.String())
	}
	cards.advanceClock(15 * time.Minute)
	expiredReplay := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, freshOpBody, nil)
	assertGalleryErrorEnvelopeAndNoStore(t, expiredReplay, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeConflict, "expired card replay op_3")

	// 7. Non-sponsor cannot approve the confirmation card.
	reqBytes, err := json.Marshal(cardCmd.Request)
	if err != nil {
		t.Fatal(err)
	}
	nonSponsorRes, err := application.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 receipt1.ApprovalRequestID,
		TenantID:           "tenant_1",
		RoomID:             "room_direct_1",
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_impostor_99",
		Request:            reqBytes,
	})
	if err != nil || nonSponsorRes.Status != "failed" || svc.clearCalls != 0 {
		t.Fatalf("non-sponsor approval must fail without calling ClearAgentGallery: res=%+v err=%v calls=%d", nonSponsorRes, err, svc.clearCalls)
	}

	// 8. TOCTOU protection: if a new generated image arrives before approval (even right before Execute),
	// execution rejects with state_conflict and does NOT hide the newly created image.
	svc.mu.Lock()
	svc.records["doc_ver_gen_new"] = &fakeGalleryRecord{
		accountID: "acct_owner_1",
		tenantID:  "tenant_1",
		item: document.GalleryItem{
			DocumentVersionID: "doc_ver_gen_new",
			DocumentID:        "doc_new",
			MessageID:         "msg_new",
			RoomID:            "room_design",
			RoomName:          "Design Studio",
			Filename:          "new-arrived-during-wait.png",
			MediaType:         "image/png",
			SizeBytes:         50000,
			SHA256:            strings.Repeat("e", 64),
			Origin:            document.GalleryItemOriginGenerated,
			Author:            document.Actor{ID: "actor_agent_1", TenantID: "tenant_1", Kind: "agent", DisplayName: "Linger"},
			CreatedAt:         time.Date(2026, 12, 28, 12, 5, 0, 0, time.UTC),
		},
	}
	svc.mu.Unlock()

	toctouRes, err := application.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 receipt1.ApprovalRequestID,
		TenantID:           "tenant_1",
		RoomID:             "room_direct_1",
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || toctouRes.Status != "failed" || !strings.Contains(toctouRes.Outcome, "state_conflict") || svc.clearCalls != 0 {
		t.Fatalf("TOCTOU drift must reject approval without calling ClearAgentGallery: res=%+v err=%v calls=%d", toctouRes, err, svc.clearCalls)
	}
	// Also test direct executeGalleryClear when drift occurs AFTER checkGalleryClearTOCTOU passes!
	execDriftRes, err := application.executeGalleryClear(context.Background(), typedcard.ClaimedDecision{
		ID:                 receipt1.ApprovalRequestID,
		TenantID:           "tenant_1",
		RoomID:             "room_direct_1",
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
	}, cardCmd.Request)
	if err != nil || execDriftRes.Status != "failed" || !strings.Contains(execDriftRes.Outcome, "state_conflict") || svc.records["doc_ver_gen_new"].hidden || svc.records["doc_ver_gen_1"].hidden {
		t.Fatalf("atomic executeGalleryClear must fail closed on concurrent drift without hiding anything: res=%+v err=%v", execDriftRes, err)
	}

	// Remove the racing image to simulate matching live state, then verify valid sponsor approval executes ClearAgentGallery
	// and soft-hides ONLY the matching origin ("generated"), leaving "uploaded" visible.
	svc.mu.Lock()
	delete(svc.records, "doc_ver_gen_new")
	svc.mu.Unlock()

	okRes, err := application.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 receipt1.ApprovalRequestID,
		TenantID:           "tenant_1",
		RoomID:             "room_direct_1",
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || okRes.Status != "succeeded" {
		t.Fatalf("valid sponsor approval should execute ClearAgentGallery: res=%+v err=%v", okRes, err)
	}
	if !svc.records["doc_ver_gen_1"].hidden || svc.records["doc_ver_up_1"].hidden {
		t.Fatalf("ClearAgentGallery must soft-hide only matching origin=generated: gen.hidden=%v up.hidden=%v",
			svc.records["doc_ver_gen_1"].hidden, svc.records["doc_ver_up_1"].hidden)
	}

	// 9. Restore individual item (dry-run -> apply) and hide + restore-all (dry-run -> apply),
	// verifying trashed-document hidden markers are preserved on restore-all.
	svc.mu.Lock()
	svc.records["doc_ver_trashed_1"] = &fakeGalleryRecord{
		accountID: "acct_owner_1",
		tenantID:  "tenant_1",
		hidden:    true,
		trashed:   true,
		item: document.GalleryItem{
			DocumentVersionID: "doc_ver_trashed_1",
			DocumentID:        "doc_trashed_1",
			Filename:          "trashed.png",
			MediaType:         "image/png",
		},
	}
	svc.mu.Unlock()

	restoreDry := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, []byte(`{"document_version_id":"doc_ver_gen_1","dry_run":true}`), nil)
	var restorePlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(restoreDry.Body.Bytes(), &restorePlan); err != nil || restorePlan.AffectedCount != 1 || !strings.HasPrefix(restorePlan.ExpectedStateVersion, "galitemv1:") {
		t.Fatalf("unexpected restore plan: status=%d plan=%+v err=%v", restoreDry.Code, restorePlan, err)
	}

	restoreApplyBody, _ := json.Marshal(map[string]any{
		"document_version_id":    "doc_ver_gen_1",
		"expected_state_version": restorePlan.ExpectedStateVersion,
		"operation_id":           "op_gal_restore_1",
	})
	restoreRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, restoreApplyBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_gal_restore_1",
	})
	if restoreRec.Code != http.StatusOK || restoreRec.Header().Get("Cache-Control") != "no-store" || svc.records["doc_ver_gen_1"].hidden {
		t.Fatalf("restore apply failed: status=%d cache=%q body=%s", restoreRec.Code, restoreRec.Header().Get("Cache-Control"), restoreRec.Body.String())
	}

	for _, id := range []string{"doc_ver_gen_1", "doc_ver_up_1"} {
		body, _ := json.Marshal(map[string]any{"document_version_id": id, "operation_id": "op_hide_" + id})
		hRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/hide", legacyToken, body, nil)
		if hRec.Code != http.StatusOK || hRec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("hide %s failed: status=%d cache=%q body=%s", id, hRec.Code, hRec.Header().Get("Cache-Control"), hRec.Body.String())
		}
	}

	restoreAllDry := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, []byte(`{"dry_run":true}`), nil)
	var restoreAllPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(restoreAllDry.Body.Bytes(), &restoreAllPlan); err != nil || restoreAllPlan.AffectedCount != 2 || !strings.HasPrefix(restoreAllPlan.ExpectedStateVersion, "galrav1:") {
		t.Fatalf("unexpected restore-all plan: status=%d plan=%+v err=%v", restoreAllDry.Code, restoreAllPlan, err)
	}
	restoreAllBody, _ := json.Marshal(map[string]any{
		"expected_state_version": restoreAllPlan.ExpectedStateVersion,
		"operation_id":           "op_restore_all_1",
	})
	restoreAllRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, restoreAllBody, nil)
	var restoreAllResult teamhubagentapi.AgentLibraryGalleryRestoreAllResult
	if err := json.Unmarshal(restoreAllRec.Body.Bytes(), &restoreAllResult); err != nil || restoreAllRec.Code != http.StatusOK || restoreAllResult.RestoredCount != 2 {
		t.Fatalf("restore-all failed: status=%d res=%+v err=%v", restoreAllRec.Code, restoreAllResult, err)
	}
	if !svc.records["doc_ver_trashed_1"].hidden {
		t.Fatal("restore-all must not clear hidden marker of trashed document")
	}

	// 10. Cross-tier operation_id conflict (P2-1):
	// (a) Tier B restore-all then Tier C clear with the same operation_id -> 409 idempotency_conflict & 0 new cards.
	crossCardsBefore := cards.count()
	raCross := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, []byte(`{"operation_id":"op_cross_tier_1"}`), nil)
	if raCross.Code != http.StatusOK {
		t.Fatalf("cross-tier restore-all got %d, want 200; body=%s", raCross.Code, raCross.Body.String())
	}
	clearCross := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"generated","operation_id":"op_cross_tier_1"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, clearCross, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "cross-tier restore-all then clear")
	if cards.count() != crossCardsBefore {
		t.Fatalf("cross-tier conflict must not open a confirmation card: before=%d after=%d", crossCardsBefore, cards.count())
	}

	// (b) Tier C clear then Tier B restore-all / hide with the same operation_id -> 409 idempotency_conflict & 0 mutations.
	clearCross2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"generated","operation_id":"op_cross_tier_2"}`), nil)
	if clearCross2.Code != http.StatusOK {
		t.Fatalf("cross-tier clear got %d, want 200; body=%s", clearCross2.Code, clearCross2.Body.String())
	}
	raCross2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, []byte(`{"operation_id":"op_cross_tier_2"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, raCross2, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "cross-tier clear then restore-all")
	hideCross2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/hide", legacyToken, []byte(`{"document_version_id":"doc_ver_gen_1","operation_id":"op_cross_tier_2"}`), nil)
	assertGalleryErrorEnvelopeAndNoStore(t, hideCross2, http.StatusConflict, teamhubagentapi.AgentApiErrorCodeIdempotencyConflict, "cross-tier clear then hide")
	if svc.records["doc_ver_gen_1"].hidden {
		t.Fatal("cross-tier conflicting hide must not mutate gallery item")
	}
}

func TestAgentLibraryGalleryFullRouterCORSAndWriteFenceEnvelopes(t *testing.T) {
	t.Parallel()

	fenceFile := filepath.Join(t.TempDir(), "upgrade-write-fence")
	svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
	authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
	application := &App{
		cfg: config.ForTest(func(c *config.Config) {
			c.PublicWebURL = "https://app.example.test:443"
			c.CORSAllowedOrigins = []string{"https://app.example.test:443"}
			c.WriteFenceFile = fenceFile
		}),
		logger:              slog.New(slog.NewTextHandler(io.Discard, nil)),
		signingKey:          []byte("0123456789abcdef0123456789abcdef"),
		agentAuth:           authz,
		agentLibraryGallery: svc,
		cliActions:          NewCliActionRegistry(),
	}
	application.registerLibraryGalleryCliActionHandlers()
	router := application.routes()

	// 1. CORS rejection on POST /api/agent/v1/library/gallery/clear with session cookie + Origin: null
	// MUST return HTTP 403 + Cache-Control: no-store + lowercase AgentApiErrorEnvelope (code: forbidden),
	// AND invalid/oversized X-Request-ID headers MUST be regenerated to a contract-valid request_id.
	for _, badReqID := range []string{"trace/123", strings.Repeat("a", 150), "has space"} {
		corsReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/library/gallery/clear", bytes.NewReader([]byte(`{"origin":"all"}`)))
		corsReq.Host = "app.example.test"
		corsReq.Header.Set("Content-Type", "application/json")
		corsReq.Header.Set("Origin", "null")
		corsReq.Header.Set("X-Request-ID", badReqID)
		corsReq.AddCookie(&http.Cookie{Name: application.cfg.CookieName, Value: "session-cookie-value"})
		corsRec := httptest.NewRecorder()
		router.ServeHTTP(corsRec, corsReq)
		assertGalleryErrorEnvelopeAndNoStore(t, corsRec, http.StatusForbidden, teamhubagentapi.AgentApiErrorCodeForbidden, "full-router CORS Origin:null badReqID="+badReqID)
		gotReqID := corsRec.Header().Get("X-Request-ID")
		if gotReqID == badReqID || !isValidRequestID(gotReqID) {
			t.Fatalf("CORS response echoed invalid X-Request-ID: in=%q out=%q", badReqID, gotReqID)
		}
		var env teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(corsRec.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode CORS envelope: %v", err)
		}
		if env.Error.RequestId != gotReqID || !isValidRequestID(env.Error.RequestId) {
			t.Fatalf("CORS envelope request_id=%q header=%q want matching valid ID", env.Error.RequestId, gotReqID)
		}
	}

	// Valid caller X-Request-ID is preserved intact.
	validReq := httptest.NewRequest(http.MethodPost, "/api/agent/v1/library/gallery/clear", bytes.NewReader([]byte(`{"origin":"all"}`)))
	validReq.Host = "app.example.test"
	validReq.Header.Set("Content-Type", "application/json")
	validReq.Header.Set("Origin", "null")
	validReq.Header.Set("X-Request-ID", "req_valid.1:2-3")
	validReq.AddCookie(&http.Cookie{Name: application.cfg.CookieName, Value: "session-cookie-value"})
	validRec := httptest.NewRecorder()
	router.ServeHTTP(validRec, validReq)
	if got := validRec.Header().Get("X-Request-ID"); got != "req_valid.1:2-3" {
		t.Fatalf("valid X-Request-ID was overwritten: got %q", got)
	}

	// 2. Active write-fence on gallery routes MUST return HTTP 503 + Cache-Control: no-store + Retry-After: 5
	// + X-TeamHub-Write-Fence: upgrading + valid AgentApiErrorEnvelope (code: dependency_unavailable,
	// details.retry_after_seconds: 5), and MUST regenerate invalid/oversized X-Request-ID headers.
	if err := os.WriteFile(fenceFile, []byte(`{"appVersion":"0.1.99"}`), 0o600); err != nil {
		t.Fatalf("write fence file: %v", err)
	}
	legacyToken := "th_agent_" + strings.Repeat("f", 43)
	for _, tc := range []struct {
		method string
		path   string
		body   []byte
		reqID  string
	}{
		{http.MethodGet, "/api/agent/v1/library/gallery", nil, "trace/123"},
		{http.MethodPost, "/api/agent/v1/library/gallery/hide", []byte(`{"document_version_id":"doc_ver_gen_1"}`), strings.Repeat("b", 150)},
		{http.MethodPost, "/api/agent/v1/library/gallery/clear", []byte(`{"origin":"generated"}`), "trace/123"},
	} {
		rec := doGalleryHTTP(router, tc.method, tc.path, legacyToken, tc.body, map[string]string{
			"X-Request-ID": tc.reqID,
		})
		assertGalleryErrorEnvelopeAndNoStore(t, rec, http.StatusServiceUnavailable, teamhubagentapi.AgentApiErrorCodeDependencyUnavailable, "full-router write-fence "+tc.method+" "+tc.path)
		if got := rec.Header().Get("Retry-After"); got != "5" {
			t.Fatalf("write-fence %s %s Retry-After=%q want 5", tc.method, tc.path, got)
		}
		if got := rec.Header().Get("X-TeamHub-Write-Fence"); got != "upgrading" {
			t.Fatalf("write-fence %s %s X-TeamHub-Write-Fence=%q want upgrading", tc.method, tc.path, got)
		}
		gotReqID := rec.Header().Get("X-Request-ID")
		if gotReqID == tc.reqID || !isValidRequestID(gotReqID) {
			t.Fatalf("write-fence %s %s echoed invalid X-Request-ID: in=%q out=%q", tc.method, tc.path, tc.reqID, gotReqID)
		}
		var env teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
			t.Fatalf("decode write-fence envelope: %v", err)
		}
		if env.Error.RequestId != gotReqID || !isValidRequestID(env.Error.RequestId) {
			t.Fatalf("write-fence envelope request_id=%q header=%q want matching valid ID", env.Error.RequestId, gotReqID)
		}
		if env.Error.Details == nil || env.Error.Details.RetryAfterSeconds == nil || *env.Error.Details.RetryAfterSeconds != 5 {
			t.Fatalf("write-fence details missing retry_after_seconds=5: %+v", env.Error.Details)
		}
	}
}
