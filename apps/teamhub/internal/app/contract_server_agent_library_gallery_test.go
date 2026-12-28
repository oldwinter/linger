package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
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
}

type fakeAgentLibraryGalleryService struct {
	mu           sync.Mutex
	records      map[string]*fakeGalleryRecord
	listCalls    int
	hideCalls    int
	restoreCalls int
	restoreAll   int
	clearCalls   int
	lastListIn   document.ListGalleryInput
	lastClearIn  document.ClearGalleryInput
}

func newFakeAgentLibraryGalleryService(records ...*fakeGalleryRecord) *fakeAgentLibraryGalleryService {
	m := make(map[string]*fakeGalleryRecord, len(records))
	for _, rec := range records {
		cp := *rec
		m[rec.item.DocumentVersionID] = &cp
	}
	return &fakeAgentLibraryGalleryService{records: m}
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
		if rec.accountID != input.AccountID || rec.tenantID != input.TenantID {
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

func (f *fakeAgentLibraryGalleryService) HideGalleryItem(_ context.Context, input document.HideGalleryItemInput) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hideCalls++
	rec, ok := f.records[input.DocumentVersionID]
	if !ok || rec.accountID != input.AccountID || rec.tenantID != input.TenantID {
		return document.ErrNotFound
	}
	rec.hidden = true
	return nil
}

func (f *fakeAgentLibraryGalleryService) RestoreGalleryItem(_ context.Context, input document.RestoreGalleryItemInput) (document.RestoreGalleryItemResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.restoreCalls++
	rec, ok := f.records[input.DocumentVersionID]
	if !ok || rec.accountID != input.AccountID || rec.tenantID != input.TenantID {
		return document.RestoreGalleryItemResult{}, document.ErrNotFound
	}
	wasHidden := rec.hidden
	rec.hidden = false
	return document.RestoreGalleryItemResult{
		DocumentVersionID: input.DocumentVersionID,
		Restored:          wasHidden,
	}, nil
}

func (f *fakeAgentLibraryGalleryService) RestoreAllGallery(_ context.Context, input document.RestoreAllGalleryInput) (document.RestoreAllGalleryResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.restoreAll++
	restored := 0
	for _, rec := range f.records {
		if rec.accountID == input.AccountID && rec.tenantID == input.TenantID && rec.hidden {
			rec.hidden = false
			restored++
		}
	}
	return document.RestoreAllGalleryResult{RestoredCount: restored}, nil
}

func (f *fakeAgentLibraryGalleryService) ClearGallery(_ context.Context, input document.ClearGalleryInput) (document.ClearGalleryResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.clearCalls++
	f.lastClearIn = input
	hidden := 0
	for _, rec := range f.records {
		if rec.accountID != input.AccountID || rec.tenantID != input.TenantID || rec.hidden {
			continue
		}
		if input.Origin != "" && input.Origin != document.GalleryOriginAll && string(rec.item.Origin) != string(input.Origin) {
			continue
		}
		if input.RoomID != "" && rec.item.RoomID != input.RoomID {
			continue
		}
		rec.hidden = true
		hidden++
	}
	return document.ClearGalleryResult{HiddenCount: hidden}, nil
}

type policyEnforcingGalleryAuthorizer struct {
	auth            agentauth.Authorization
	activeSweep     bool
	isLegacyChecked int
}

func (p *policyEnforcingGalleryAuthorizer) IsLegacyReadOnlySweep(_ context.Context, token string) (bool, error) {
	if !strings.HasPrefix(token, "th_agent_") {
		return false, nil
	}
	p.isLegacyChecked++
	return p.activeSweep, nil
}

func (p *policyEnforcingGalleryAuthorizer) Authorize(ctx context.Context, _ string, action string) (agentauth.Authorization, error) {
	auth := p.auth
	if p.activeSweep {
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
	key     string
	roomID  string
	command typedcard.DecisionCommand
	result  typedcard.CreateResult
}

func newAgentLibraryGalleryTestHarness(t *testing.T, svc *fakeAgentLibraryGalleryService, authz agentauth.Authorizer) (*App, *gin.Engine, *[]recordedGalleryCard, []byte) {
	t.Helper()
	gin.SetMode(gin.TestMode)

	signingKey := []byte("0123456789abcdef0123456789abcdef")
	cards := make([]recordedGalleryCard, 0, 4)
	cardsByKey := map[string]recordedGalleryCard{}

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
	application.cliCreateDecision = func(_ context.Context, roomID, _, key string, _ []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error) {
		if existing, ok := cardsByKey[key]; ok {
			replay := existing.result
			replay.Replay = true
			return replay, nil
		}
		exp := time.Date(2026, 12, 28, 12, 30, 0, 0, time.UTC)
		idx := len(cards) + 1
		res := typedcard.CreateResult{
			DecisionID: "dec_gal_" + string(rune('0'+idx)),
			MessageID:  "msg_gal_" + string(rune('0'+idx)),
			Status:     http.StatusOK,
			ExpiresAt:  &exp,
		}
		entry := recordedGalleryCard{key: key, roomID: roomID, command: command, result: res}
		cards = append(cards, entry)
		cardsByKey[key] = entry
		return res, nil
	}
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
	return application, engine, &cards, signingKey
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
				RoomName:          "Design /Users/alice/.ssh/id_rsa Studio",
				Filename:          "draft /Users/alice/secret/banner.png sk-1234567890abcdef1234567890abcdef",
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
					DisplayName: "Linger /home/alice/token",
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

	// 1. Unauthenticated and human session cookie -> 401 on all 5 routes.
	t.Run("unauthenticated_and_human_cookie_401", func(t *testing.T) {
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		for _, rt := range allRoutes {
			var body []byte
			if rt.body != "" {
				body = []byte(rt.body)
			}
			recNoAuth := doGalleryHTTP(router, rt.method, rt.path, "", body, nil)
			if recNoAuth.Code != http.StatusUnauthorized {
				t.Fatalf("%s without auth got %d, want 401; body=%s", rt.name, recNoAuth.Code, recNoAuth.Body.String())
			}
			recCookie := doGalleryHTTP(router, rt.method, rt.path, "", body, map[string]string{
				"Cookie": "linger_session=human_cookie_123",
			})
			if recCookie.Code != http.StatusUnauthorized {
				t.Fatalf("%s with human cookie got %d, want 401; body=%s", rt.name, recCookie.Code, recCookie.Body.String())
			}
		}
		if len(*cards) != 0 || svc.hideCalls != 0 || svc.clearCalls != 0 {
			t.Fatalf("unauthenticated probes caused side effects: cards=%d hide=%d clear=%d", len(*cards), svc.hideCalls, svc.clearCalls)
		}
	})

	// 2. General Agent (even sponsor-owned) -> 403 on all 5 routes.
	t.Run("general_agent_forbidden_403", func(t *testing.T) {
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
			if rec.Code != http.StatusForbidden {
				t.Fatalf("general agent %s got %d, want 403; body=%s", rt.name, rec.Code, rec.Body.String())
			}
		}
		if len(*cards) != 0 {
			t.Fatalf("general agent must never open confirmation cards, got %d", len(*cards))
		}
	})

	// 3. Unbound / wrong-owner actor -> 403 on all 5 routes.
	t.Run("unbound_and_wrong_owner_403", func(t *testing.T) {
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
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s/%s got %d, want 403; body=%s", tc.name, rt.name, rec.Code, rec.Body.String())
				}
			}
			if len(*cards) != 0 {
				t.Fatalf("%s must not open confirmation cards", tc.name)
			}
		}
	})

	// 4. ExternalTaint and TaskContext -> 403 on all 5 routes.
	t.Run("external_taint_and_task_context_403", func(t *testing.T) {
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
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s/%s got %d, want 403; body=%s", mode, rt.name, rec.Code, rec.Body.String())
				}
			}
			if len(*cards) != 0 {
				t.Fatalf("%s must never open confirmation cards", mode)
			}
		}
	})

	// 5. read_only_sweep (BOTH th_run_* AND legacy th_agent_* tokens):
	// GET /library/gallery -> 200; all 4 write routes (including dry_run) -> 403 & 0 cards.
	t.Run("read_only_sweep_run_and_legacy_tokens", func(t *testing.T) {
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
			if listRec.Code != http.StatusOK {
				t.Fatalf("%s GET gallery got %d, want 200; body=%s", tok.label, listRec.Code, listRec.Body.String())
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
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s POST %s got %d, want 403; body=%s", tok.label, w.path, rec.Code, rec.Body.String())
				}
			}
		}
		if len(*cards) != 0 || svc.hideCalls != 0 || svc.restoreCalls != 0 || svc.restoreAll != 0 || svc.clearCalls != 0 {
			t.Fatalf("read_only_sweep triggered side effects: cards=%d hide=%d restore=%d restoreAll=%d clear=%d",
				len(*cards), svc.hideCalls, svc.restoreCalls, svc.restoreAll, svc.clearCalls)
		}
	})

	// 6. Cross-tenant document_version_id / room_id -> 404 or 0 results (zero existence leak).
	t.Run("cross_tenant_isolation_zero_existence_leak", func(t *testing.T) {
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		// Foreign room_id on list returns 200 with empty [] arrays (never null, never leaks foreign item).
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

		// Foreign document_version_id on hide / hide --dry-run / restore / restore --dry-run -> 404.
		for _, tc := range []struct {
			path string
			body string
		}{
			{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_foreign_1"}`},
			{"/api/agent/v1/library/gallery/hide", `{"document_version_id":"doc_ver_foreign_1","dry_run":true}`},
			{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_foreign_1"}`},
			{"/api/agent/v1/library/gallery/restore", `{"document_version_id":"doc_ver_foreign_1","dry_run":true}`},
		} {
			rec := doGalleryHTTP(router, http.MethodPost, tc.path, legacyToken, []byte(tc.body), nil)
			if rec.Code != http.StatusNotFound {
				t.Fatalf("cross-tenant %s (%s) got %d, want 404; body=%s", tc.path, tc.body, rec.Code, rec.Body.String())
			}
		}

		// Foreign room_id on clear -> 409 (empty scope) with zero cards created.
		clearRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"room_id":"room_foreign"}`), nil)
		if clearRec.Code != http.StatusConflict {
			t.Fatalf("clear foreign room got %d, want 409; body=%s", clearRec.Code, clearRec.Body.String())
		}
		if len(*cards) != 0 {
			t.Fatalf("clear foreign room must not create confirmation card, got %d", len(*cards))
		}
	})

	// 7. Strict input validation (fail-closed 400).
	t.Run("input_validation_fail_closed_400", func(t *testing.T) {
		svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
		authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
		_, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

		badGets := []string{
			"/api/agent/v1/library/gallery?origin=invalid",
			"/api/agent/v1/library/gallery?origin=all&origin=generated",
			"/api/agent/v1/library/gallery?origin=",
			"/api/agent/v1/library/gallery?limit=0",
			"/api/agent/v1/library/gallery?limit=101",
			"/api/agent/v1/library/gallery?limit=abc",
			"/api/agent/v1/library/gallery?hidden_only=maybe",
			"/api/agent/v1/library/gallery?room_id=",
			"/api/agent/v1/library/gallery?room_id=bad%20id",
			"/api/agent/v1/library/gallery?q=" + strings.Repeat("x", 201),
			"/api/agent/v1/library/gallery?q=hello%00world",
			"/api/agent/v1/library/gallery?cursor=",
		}
		for _, target := range badGets {
			rec := doGalleryHTTP(router, http.MethodGet, target, legacyToken, nil, nil)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("GET %s got %d, want 400; body=%s", target, rec.Code, rec.Body.String())
			}
		}

		badPosts := []struct {
			name    string
			path    string
			body    string
			headers map[string]string
		}{
			{"invalid_json", "/api/agent/v1/library/gallery/hide", `{not-json`, nil},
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
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s (%s) got %d, want 400; body=%s", tc.name, tc.path, rec.Code, rec.Body.String())
			}
		}
		if len(*cards) != 0 {
			t.Fatalf("invalid requests must not create confirmation cards, got %d", len(*cards))
		}
	})
}

func TestAgentLibraryGallerySanitizationCacheControlAndNonNullArrays(t *testing.T) {
	t.Parallel()

	legacyToken := "th_agent_" + strings.Repeat("c", 43)
	svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
	authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
	_, router, _, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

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
		"acct_owner_1",
		"account_id",
		"doc_ver_foreign_1",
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

func TestAgentLibraryGalleryTierCLifecycleTOCTOUAndRestoreFlow(t *testing.T) {
	t.Parallel()

	legacyToken := "th_agent_" + strings.Repeat("d", 43)
	svc := newFakeAgentLibraryGalleryService(sampleGalleryRecords()...)
	authz := &policyEnforcingGalleryAuthorizer{auth: sampleAnotherMeGalleryAuth()}
	application, router, cards, _ := newAgentLibraryGalleryTestHarness(t, svc, authz)

	// 1. Empty scope on clear: dry_run returns 200 plan with affected_count=0 (no card);
	// real clear fails closed with 409 (no card).
	emptyDryRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"room_id":"room_empty","dry_run":true}`), nil)
	if emptyDryRec.Code != http.StatusOK {
		t.Fatalf("empty clear dry_run got %d, want 200; body=%s", emptyDryRec.Code, emptyDryRec.Body.String())
	}
	if emptyDryRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("dry_run Cache-Control=%q, want no-store", emptyDryRec.Header().Get("Cache-Control"))
	}
	var emptyPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(emptyDryRec.Body.Bytes(), &emptyPlan); err != nil {
		t.Fatalf("decode empty clear plan: %v", err)
	}
	if !emptyPlan.DryRun || emptyPlan.AffectedCount != 0 || emptyPlan.Tier != teamhubagentapi.AgentDryRunTierC || !emptyPlan.RequiresConfirmation {
		t.Fatalf("unexpected empty clear plan: %+v", emptyPlan)
	}
	emptyApplyRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"room_id":"room_empty"}`), nil)
	if emptyApplyRec.Code != http.StatusConflict {
		t.Fatalf("empty clear apply got %d, want 409; body=%s", emptyApplyRec.Code, emptyApplyRec.Body.String())
	}
	if len(*cards) != 0 {
		t.Fatalf("empty clear must not create confirmation cards, got %d", len(*cards))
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
	if len(*cards) != 0 {
		t.Fatalf("dry_run must not create confirmation cards, got %d", len(*cards))
	}

	// 3. Stale expected_state_version fails closed with 409 and creates 0 cards.
	staleRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, []byte(`{"origin":"generated","expected_state_version":"galv1:00000000000000000000000000000000"}`), nil)
	if staleRec.Code != http.StatusConflict {
		t.Fatalf("stale clear got %d, want 409; body=%s", staleRec.Code, staleRec.Body.String())
	}
	if len(*cards) != 0 {
		t.Fatalf("stale clear must not create confirmation cards, got %d", len(*cards))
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
	if rec1.Code != http.StatusOK {
		t.Fatalf("clear apply got %d, want 200; body=%s", rec1.Code, rec1.Body.String())
	}
	if rec1.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("clear confirmation Cache-Control=%q, want no-store", rec1.Header().Get("Cache-Control"))
	}
	var receipt1 CliPendingConfirmationResponse
	if err := json.Unmarshal(rec1.Body.Bytes(), &receipt1); err != nil {
		t.Fatalf("decode receipt1: %v", err)
	}
	if receipt1.Status != "pending_confirmation" || receipt1.ActionCode != "gallery.clear" || receipt1.ApprovalRequestID == "" {
		t.Fatalf("unexpected confirmation receipt: %+v", receipt1)
	}
	if len(*cards) != 1 {
		t.Fatalf("expected 1 confirmation card, got %d", len(*cards))
	}
	cardCmd := (*cards)[0].command.CliActionConfirmation
	if cardCmd == nil || cardCmd.View.RiskFlags != nil || cardCmd.Request.ExpectedStateVersion != clearPlan.ExpectedStateVersion {
		t.Fatalf("unexpected card command: %+v", cardCmd)
	}

	// 5. Duplicate operation_id reuses the pending card instead of creating a second one.
	rec2 := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/clear", legacyToken, clearBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_gal_clear_1",
	})
	if rec2.Code != http.StatusOK {
		t.Fatalf("duplicate clear got %d, want 200", rec2.Code)
	}
	var receipt2 CliPendingConfirmationResponse
	if err := json.Unmarshal(rec2.Body.Bytes(), &receipt2); err != nil {
		t.Fatal(err)
	}
	if receipt2.ApprovalRequestID != receipt1.ApprovalRequestID || len(*cards) != 1 {
		t.Fatalf("duplicate operation_id should reuse pending card: first=%s second=%s count=%d", receipt1.ApprovalRequestID, receipt2.ApprovalRequestID, len(*cards))
	}

	// 6. Non-sponsor cannot approve the confirmation card.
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
		t.Fatalf("non-sponsor approval must fail without calling ClearGallery: res=%+v err=%v calls=%d", nonSponsorRes, err, svc.clearCalls)
	}

	// 7. TOCTOU protection: if a new generated image arrives before approval,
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
		t.Fatalf("TOCTOU drift must reject approval without calling ClearGallery: res=%+v err=%v calls=%d", toctouRes, err, svc.clearCalls)
	}

	// Remove the racing image to simulate a matching live state, then verify valid sponsor approval executes ClearGallery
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
	if err != nil || okRes.Status != "succeeded" || svc.clearCalls != 1 {
		t.Fatalf("valid sponsor approval should execute ClearGallery: res=%+v err=%v calls=%d", okRes, err, svc.clearCalls)
	}
	if !svc.records["doc_ver_gen_1"].hidden || svc.records["doc_ver_up_1"].hidden {
		t.Fatalf("ClearGallery must soft-hide only matching origin=generated: gen.hidden=%v up.hidden=%v",
			svc.records["doc_ver_gen_1"].hidden, svc.records["doc_ver_up_1"].hidden)
	}

	// 8. Restore individual item (dry-run -> apply) and hide + restore-all (dry-run -> apply).
	restoreDry := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, []byte(`{"document_version_id":"doc_ver_gen_1","dry_run":true}`), nil)
	if restoreDry.Code != http.StatusOK {
		t.Fatalf("restore dry_run got %d, want 200; body=%s", restoreDry.Code, restoreDry.Body.String())
	}
	var restorePlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(restoreDry.Body.Bytes(), &restorePlan); err != nil {
		t.Fatal(err)
	}
	if restorePlan.AffectedCount != 1 || !strings.HasPrefix(restorePlan.ExpectedStateVersion, "galitemv1:") {
		t.Fatalf("unexpected restore plan: %+v", restorePlan)
	}

	restoreApplyBody, _ := json.Marshal(map[string]any{
		"document_version_id":    "doc_ver_gen_1",
		"expected_state_version": restorePlan.ExpectedStateVersion,
		"operation_id":           "op_gal_restore_1",
	})
	restoreRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore", legacyToken, restoreApplyBody, map[string]string{
		"X-TeamHub-Operation-Id": "op_gal_restore_1",
	})
	if restoreRec.Code != http.StatusOK {
		t.Fatalf("restore apply got %d, want 200; body=%s", restoreRec.Code, restoreRec.Body.String())
	}
	if restoreRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("restore Cache-Control=%q, want no-store", restoreRec.Header().Get("Cache-Control"))
	}
	if svc.records["doc_ver_gen_1"].hidden {
		t.Fatal("expected doc_ver_gen_1 restored to visible")
	}

	// Hide both items via gallery hide (checking dry-run first), then restore-all.
	hideDry := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/hide", legacyToken, []byte(`{"document_version_id":"doc_ver_up_1","dry_run":true}`), nil)
	if hideDry.Code != http.StatusOK {
		t.Fatalf("hide dry_run got %d, want 200; body=%s", hideDry.Code, hideDry.Body.String())
	}
	for _, id := range []string{"doc_ver_gen_1", "doc_ver_up_1"} {
		body, _ := json.Marshal(map[string]any{"document_version_id": id, "operation_id": "op_hide_" + id})
		hRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/hide", legacyToken, body, nil)
		if hRec.Code != http.StatusOK || hRec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("hide %s got status=%d cache=%q body=%s", id, hRec.Code, hRec.Header().Get("Cache-Control"), hRec.Body.String())
		}
	}

	restoreAllDry := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, []byte(`{"dry_run":true}`), nil)
	if restoreAllDry.Code != http.StatusOK {
		t.Fatalf("restore-all dry_run got %d, want 200; body=%s", restoreAllDry.Code, restoreAllDry.Body.String())
	}
	var restoreAllPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(restoreAllDry.Body.Bytes(), &restoreAllPlan); err != nil {
		t.Fatal(err)
	}
	if restoreAllPlan.AffectedCount != 2 || !strings.HasPrefix(restoreAllPlan.ExpectedStateVersion, "galrav1:") {
		t.Fatalf("unexpected restore-all plan: %+v", restoreAllPlan)
	}

	restoreAllBody, _ := json.Marshal(map[string]any{
		"expected_state_version": restoreAllPlan.ExpectedStateVersion,
		"operation_id":           "op_restore_all_1",
	})
	restoreAllRec := doGalleryHTTP(router, http.MethodPost, "/api/agent/v1/library/gallery/restore-all", legacyToken, restoreAllBody, nil)
	if restoreAllRec.Code != http.StatusOK || restoreAllRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("restore-all apply got status=%d cache=%q body=%s", restoreAllRec.Code, restoreAllRec.Header().Get("Cache-Control"), restoreAllRec.Body.String())
	}
	var restoreAllResult teamhubagentapi.AgentLibraryGalleryRestoreAllResult
	if err := json.Unmarshal(restoreAllRec.Body.Bytes(), &restoreAllResult); err != nil {
		t.Fatal(err)
	}
	if restoreAllResult.RestoredCount != 2 || svc.records["doc_ver_gen_1"].hidden || svc.records["doc_ver_up_1"].hidden {
		t.Fatalf("expected 2 items restored: result=%+v gen.hidden=%v up.hidden=%v",
			restoreAllResult, svc.records["doc_ver_gen_1"].hidden, svc.records["doc_ver_up_1"].hidden)
	}
}
