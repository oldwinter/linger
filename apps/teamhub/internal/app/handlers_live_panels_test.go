package app

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type inMemLivePanelQueries struct {
	mu          sync.Mutex
	rows        map[string]store.PinnedWidget
	shares      map[string]store.LivePanelShare
	routines    map[string]store.HasPinnedWidgetRoutineAccessRow
	routineRuns map[string]store.ListLatestRoutineRunsByRoutineIDsRow
	clock       time.Time
}

func newInMemLivePanelQueries() *inMemLivePanelQueries {
	return &inMemLivePanelQueries{
		rows:        make(map[string]store.PinnedWidget),
		shares:      make(map[string]store.LivePanelShare),
		routines:    make(map[string]store.HasPinnedWidgetRoutineAccessRow),
		routineRuns: make(map[string]store.ListLatestRoutineRunsByRoutineIDsRow),
		clock:       time.Date(2026, 12, 15, 9, 0, 0, 0, time.UTC),
	}
}

func (q *inMemLivePanelQueries) ListBriefingRooms(context.Context, store.ListBriefingRoomsParams) ([]string, error) {
	return nil, nil
}
func (q *inMemLivePanelQueries) ListBriefingExcerpts(context.Context, store.ListBriefingExcerptsParams) ([]store.ListBriefingExcerptsRow, error) {
	return nil, nil
}
func (q *inMemLivePanelQueries) LockPinnedWidgetsOwner(context.Context, store.LockPinnedWidgetsOwnerParams) error {
	return nil
}
func (q *inMemLivePanelQueries) HasPinnedWidgetSourceAccess(context.Context, store.HasPinnedWidgetSourceAccessParams) (string, error) {
	return "", pgx.ErrNoRows
}
func (q *inMemLivePanelQueries) HasPinnedWidgetRoutineAccess(_ context.Context, arg store.HasPinnedWidgetRoutineAccessParams) (store.HasPinnedWidgetRoutineAccessRow, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	r, ok := q.routines[arg.TenantID+"|"+arg.OwnerActorID+"|"+arg.RoutineID]
	if !ok {
		return store.HasPinnedWidgetRoutineAccessRow{}, pgx.ErrNoRows
	}
	return r, nil
}
func (q *inMemLivePanelQueries) ListPinnedWidgetsByOwner(_ context.Context, arg store.ListPinnedWidgetsByOwnerParams) ([]store.PinnedWidget, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	var out []store.PinnedWidget
	for _, r := range q.rows {
		if r.TenantID == arg.TenantID && r.OwnerActorID == arg.OwnerActorID {
			out = append(out, r)
		}
	}
	return out, nil
}
func (q *inMemLivePanelQueries) GetPinnedWidgetByIDForOwner(_ context.Context, arg store.GetPinnedWidgetByIDForOwnerParams) (store.PinnedWidget, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	r, ok := q.rows[arg.ID]
	if !ok || r.TenantID != arg.TenantID || r.OwnerActorID != arg.OwnerActorID {
		return store.PinnedWidget{}, pgx.ErrNoRows
	}
	return r, nil
}
func (q *inMemLivePanelQueries) CountPinnedWidgetsByOwner(_ context.Context, arg store.CountPinnedWidgetsByOwnerParams) (int64, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	var n int64
	for _, r := range q.rows {
		if r.TenantID == arg.TenantID && r.OwnerActorID == arg.OwnerActorID {
			n++
		}
	}
	return n, nil
}
func (q *inMemLivePanelQueries) CountDesktopPinnedWidgetsByOwner(_ context.Context, arg store.CountDesktopPinnedWidgetsByOwnerParams) (int64, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	var n int64
	for _, r := range q.rows {
		if r.TenantID == arg.TenantID && r.OwnerActorID == arg.OwnerActorID && r.DesktopPinned {
			n++
		}
	}
	return n, nil
}
func (q *inMemLivePanelQueries) InsertPinnedWidget(_ context.Context, arg store.InsertPinnedWidgetParams) (store.PinnedWidget, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.clock = q.clock.Add(time.Second)
	ts := pgtype.Timestamptz{Time: q.clock, Valid: true}
	row := store.PinnedWidget{
		ID:               arg.ID,
		TenantID:         arg.TenantID,
		OwnerActorID:     arg.OwnerActorID,
		SourceRoomID:     arg.SourceRoomID,
		SourceMessageID:  arg.SourceMessageID,
		Title:            arg.Title,
		HtmlFragment:     arg.HtmlFragment,
		SummaryJson:      append([]byte(nil), arg.SummaryJson...),
		SizePreset:       arg.SizePreset,
		DesktopPinned:    arg.DesktopPinned,
		CreatedAt:        ts,
		UpdatedAt:        ts,
		PanelKind:        arg.PanelKind,
		TemplateKind:     arg.TemplateKind,
		DockHome:         arg.DockHome,
		DockSidebar:      arg.DockSidebar,
		PanelSpecJson:    append([]byte(nil), arg.PanelSpecJson...),
		BoundRoutineID:   arg.BoundRoutineID,
		LastRefreshedAt:  arg.LastRefreshedAt,
		RefreshStatus:    arg.RefreshStatus,
		RefreshErrorCode: arg.RefreshErrorCode,
	}
	q.rows[row.ID] = row
	return row, nil
}
func (q *inMemLivePanelQueries) UpdatePinnedWidget(_ context.Context, arg store.UpdatePinnedWidgetParams) (store.PinnedWidget, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	row, ok := q.rows[arg.ID]
	if !ok || row.TenantID != arg.TenantID || row.OwnerActorID != arg.OwnerActorID {
		return store.PinnedWidget{}, pgx.ErrNoRows
	}
	q.clock = q.clock.Add(time.Second)
	row.Title = arg.Title
	row.HtmlFragment = arg.HtmlFragment
	row.SizePreset = arg.SizePreset
	row.DesktopPinned = arg.DesktopPinned
	row.SummaryJson = append([]byte(nil), arg.SummaryJson...)
	row.PanelKind = arg.PanelKind
	row.TemplateKind = arg.TemplateKind
	row.DockHome = arg.DockHome
	row.DockSidebar = arg.DockSidebar
	row.PanelSpecJson = append([]byte(nil), arg.PanelSpecJson...)
	row.BoundRoutineID = arg.BoundRoutineID
	row.LastRefreshedAt = arg.LastRefreshedAt
	row.RefreshStatus = arg.RefreshStatus
	row.RefreshErrorCode = arg.RefreshErrorCode
	row.UpdatedAt = pgtype.Timestamptz{Time: q.clock, Valid: true}
	q.rows[row.ID] = row
	return row, nil
}
func (q *inMemLivePanelQueries) DeletePinnedWidget(_ context.Context, arg store.DeletePinnedWidgetParams) (int64, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if _, ok := q.rows[arg.ID]; !ok {
		return 0, nil
	}
	delete(q.rows, arg.ID)
	return 1, nil
}
func (q *inMemLivePanelQueries) ListLatestRoutineRunsByRoutineIDs(context.Context, store.ListLatestRoutineRunsByRoutineIDsParams) ([]store.ListLatestRoutineRunsByRoutineIDsRow, error) {
	return nil, nil
}
func (q *inMemLivePanelQueries) InsertLivePanelShare(_ context.Context, arg store.InsertLivePanelShareParams) (store.LivePanelShare, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.clock = q.clock.Add(time.Second)
	ts := pgtype.Timestamptz{Time: q.clock, Valid: true}
	row := store.LivePanelShare{
		ID:                   arg.ID,
		TenantID:             arg.TenantID,
		WidgetID:             arg.WidgetID,
		OwnerActorID:         arg.OwnerActorID,
		TokenHash:            append([]byte(nil), arg.TokenHash...),
		Title:                arg.Title,
		Description:          arg.Description,
		SnapshotSpecJson:     append([]byte(nil), arg.SnapshotSpecJson...),
		SnapshotHtml:         arg.SnapshotHtml,
		CompanionSlug:        arg.CompanionSlug,
		CompanionPublicUrl:   arg.CompanionPublicUrl,
		AllowTeamLiveRefresh: arg.AllowTeamLiveRefresh,
		CreatedAt:            ts,
		UpdatedAt:            ts,
	}
	q.shares[row.ID] = row
	return row, nil
}
func (q *inMemLivePanelQueries) ListLivePanelSharesByWidget(_ context.Context, arg store.ListLivePanelSharesByWidgetParams) ([]store.LivePanelShare, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	var out []store.LivePanelShare
	for _, s := range q.shares {
		if s.TenantID == arg.TenantID && s.OwnerActorID == arg.OwnerActorID && s.WidgetID == arg.WidgetID && !s.RevokedAt.Valid {
			out = append(out, s)
		}
	}
	return out, nil
}
func (q *inMemLivePanelQueries) RevokeLivePanelShare(_ context.Context, arg store.RevokeLivePanelShareParams) (int64, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	s, ok := q.shares[arg.ID]
	if !ok || s.RevokedAt.Valid {
		return 0, nil
	}
	s.RevokedAt = pgtype.Timestamptz{Time: q.clock, Valid: true}
	q.shares[s.ID] = s
	return 1, nil
}
func (q *inMemLivePanelQueries) GetActiveLivePanelShareByTokenHash(_ context.Context, tokenHash []byte) (store.GetActiveLivePanelShareByTokenHashRow, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, s := range q.shares {
		if !s.RevokedAt.Valid && string(s.TokenHash) == string(tokenHash) {
			w, ok := q.rows[s.WidgetID]
			if !ok {
				return store.GetActiveLivePanelShareByTokenHashRow{}, pgx.ErrNoRows
			}
			return store.GetActiveLivePanelShareByTokenHashRow{
				ID:                   s.ID,
				TenantID:             s.TenantID,
				WidgetID:             s.WidgetID,
				OwnerActorID:         s.OwnerActorID,
				TokenHash:            s.TokenHash,
				Title:                s.Title,
				Description:          s.Description,
				SnapshotSpecJson:     s.SnapshotSpecJson,
				SnapshotHtml:         s.SnapshotHtml,
				CompanionSlug:        s.CompanionSlug,
				CompanionPublicUrl:   s.CompanionPublicUrl,
				AllowTeamLiveRefresh: s.AllowTeamLiveRefresh,
				CreatedAt:            s.CreatedAt,
				UpdatedAt:            s.UpdatedAt,
				RevokedAt:            s.RevokedAt,
				LiveTitle:            w.Title,
				LiveTemplateKind:     w.TemplateKind,
				LivePanelSpecJson:    w.PanelSpecJson,
				LiveHtmlFragment:     w.HtmlFragment,
				LiveLastRefreshedAt:  w.LastRefreshedAt,
				LiveUpdatedAt:        w.UpdatedAt,
			}, nil
		}
	}
	return store.GetActiveLivePanelShareByTokenHashRow{}, pgx.ErrNoRows
}

func TestLivePanelsHandlersEndToEndLifecycle(t *testing.T) {
	t.Parallel()

	fq := newInMemLivePanelQueries()
	svc := pinnedwidget.NewServiceWithRunner(fq, func(_ context.Context, fn func(pinnedwidget.Queries) error) error {
		return fn(fq)
	}, nil, nil)
	app := &App{pinnedWidgets: svc}

	// 1. Generate a Briefing Dashboard panel docked to Home + Sidebar.
	cGen, recGen := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/generate",
		`{"template_kind":"briefing_dashboard","title":"Engineering Morning Board","dock_home":true,"dock_sidebar":true}`,
		"ten_1", "", "ten_1", "actor_1",
	)
	app.generateLivePanel(cGen)
	if recGen.Code != http.StatusCreated {
		t.Fatalf("generateLivePanel status = %d body=%s", recGen.Code, recGen.Body.String())
	}
	var panel httpapi.PinnedWidget
	if err := json.Unmarshal(recGen.Body.Bytes(), &panel); err != nil {
		t.Fatalf("decode panel: %v", err)
	}
	if panel.DockHome == nil || !*panel.DockHome || panel.DockSidebar == nil || !*panel.DockSidebar {
		t.Fatalf("expected dock_home=true and dock_sidebar=true")
	}

	// 2. Reply to the chart block to switch line -> bar.
	replyBody, _ := json.Marshal(map[string]any{
		"expected_updated_at": panel.UpdatedAt,
		"block_id":            "blk_trend",
		"prompt":              "Switch line chart to bar chart",
		"mode":                "revise",
		"operation": map[string]any{
			"kind":       "set_chart_type",
			"chart_type": "bar",
		},
	})
	cRep, recRep := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/"+panel.Id+"/reply",
		string(replyBody),
		"ten_1", panel.Id, "ten_1", "actor_1",
	)
	app.replyLivePanelBlock(cRep)
	if recRep.Code != http.StatusOK {
		t.Fatalf("replyLivePanelBlock status = %d body=%s", recRep.Code, recRep.Body.String())
	}
	var repResp httpapi.LivePanelReplyResponse
	if err := json.Unmarshal(recRep.Body.Bytes(), &repResp); err != nil {
		t.Fatalf("decode reply response: %v", err)
	}
	if !repResp.Revised || repResp.Widget.PanelSpec == nil || *repResp.Widget.PanelSpec.Blocks[1].ChartType != httpapi.LivePanelChartBar {
		t.Fatalf("expected bar chart after reply, got %+v", repResp)
	}

	// 3. Create Quick Actions panel and verify fail-closed Approval Guardrail.
	cQA, recQA := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/generate",
		`{"template_kind":"quick_actions","title":"Ops Shortcuts"}`,
		"ten_1", "", "ten_1", "actor_1",
	)
	app.generateLivePanel(cQA)
	if recQA.Code != http.StatusCreated {
		t.Fatalf("generate quick_actions status = %d body=%s", recQA.Code, recQA.Body.String())
	}
	var qaPanel httpapi.PinnedWidget
	_ = json.Unmarshal(recQA.Body.Bytes(), &qaPanel)

	cActUnapproved, recActUnapproved := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/"+qaPanel.Id+"/actions/act_daily_brief/execute",
		`{"approved":false}`,
		"ten_1", qaPanel.Id, "ten_1", "actor_1",
	)
	cActUnapproved.Params = append(cActUnapproved.Params, gin.Param{Key: "actionId", Value: "act_daily_brief"})
	app.executeLivePanelAction(cActUnapproved)
	if recActUnapproved.Code != http.StatusOK {
		t.Fatalf("execute unapproved status = %d body=%s", recActUnapproved.Code, recActUnapproved.Body.String())
	}
	var actResp httpapi.LivePanelActionExecuteResponse
	_ = json.Unmarshal(recActUnapproved.Body.Bytes(), &actResp)
	if actResp.Status != httpapi.LivePanelActionExecApprovalRequired || actResp.Preview == nil {
		t.Fatalf("expected approval_required preview, got %+v", actResp)
	}

	// Read-only action runs directly without approval.
	cActRO, recActRO := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/"+qaPanel.Id+"/actions/act_refresh_panel/execute",
		`{}`,
		"ten_1", qaPanel.Id, "ten_1", "actor_1",
	)
	cActRO.Params = append(cActRO.Params, gin.Param{Key: "actionId", Value: "act_refresh_panel"})
	app.executeLivePanelAction(cActRO)
	if recActRO.Code != http.StatusOK {
		t.Fatalf("execute read_only status = %d body=%s", recActRO.Code, recActRO.Body.String())
	}
	var actROResp httpapi.LivePanelActionExecuteResponse
	_ = json.Unmarshal(recActRO.Body.Bytes(), &actROResp)
	if actROResp.Status != httpapi.LivePanelActionExecSucceeded {
		t.Fatalf("expected read_only action succeeded, got %+v", actROResp)
	}

	// 4. Create Public Garden Share with allow_team_live_refresh=true.
	cShare, recShare := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/"+panel.Id+"/shares",
		`{"title":"Public Morning Snapshot","description":"Weekly KPIs","allow_team_live_refresh":true}`,
		"ten_1", panel.Id, "ten_1", "actor_1",
	)
	app.createLivePanelShare(cShare)
	if recShare.Code != http.StatusCreated {
		t.Fatalf("createLivePanelShare status = %d body=%s", recShare.Code, recShare.Body.String())
	}
	var shareResp httpapi.CreateLivePanelShareResponse
	_ = json.Unmarshal(recShare.Body.Bytes(), &shareResp)
	if shareResp.Share.ShareToken == nil || *shareResp.Share.ShareToken == "" {
		t.Fatalf("expected share_token on create")
	}
	token := *shareResp.Share.ShareToken

	// 5a. Anonymous visitor reads frozen snapshot -> 200 with can_live_refresh=false.
	recAnon := httptest.NewRecorder()
	cAnon, _ := gin.CreateTestContext(recAnon)
	cAnon.Request = httptest.NewRequest(http.MethodPost, "/v0/shared-live-panels/read", strings.NewReader(`{"token":"`+token+`","mode":"snapshot"}`))
	cAnon.Request.Header.Set("Content-Type", "application/json")
	cAnon.Set("request_id", "req_anon")
	app.readSharedLivePanel(cAnon)
	if recAnon.Code != http.StatusOK {
		t.Fatalf("anonymous readSharedLivePanel status = %d body=%s", recAnon.Code, recAnon.Body.String())
	}
	var anonRead httpapi.ReadSharedLivePanelResponse
	_ = json.Unmarshal(recAnon.Body.Bytes(), &anonRead)
	if anonRead.CanLiveRefresh || anonRead.Mode != httpapi.SharedLivePanelRespModeSnapshot {
		t.Fatalf("anonymous viewer must get snapshot only, got %+v", anonRead)
	}

	// 5b. Anonymous visitor trying mode=live -> 403 LIVE_REFRESH_FORBIDDEN.
	recAnonLive := httptest.NewRecorder()
	cAnonLive, _ := gin.CreateTestContext(recAnonLive)
	cAnonLive.Request = httptest.NewRequest(http.MethodPost, "/v0/shared-live-panels/read", strings.NewReader(`{"token":"`+token+`","mode":"live"}`))
	cAnonLive.Request.Header.Set("Content-Type", "application/json")
	cAnonLive.Set("request_id", "req_anon_live")
	app.readSharedLivePanel(cAnonLive)
	if recAnonLive.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for anonymous live refresh, got %d body=%s", recAnonLive.Code, recAnonLive.Body.String())
	}

	// 5c. Signed-in member of the same Tenant reading mode=live -> 200 live projection.
	app.cfg.CookieName = "linger_session"
	app.sessionLoaderOverride = func(context.Context, []byte) (store.GetActiveSessionRow, error) {
		return store.GetActiveSessionRow{
			AccountID:     "acct_teammate",
			HumanTenantID: "ten_1",
			HumanActorID:  "actor_teammate",
		}, nil
	}
	recTeamLive := httptest.NewRecorder()
	cTeamLive, _ := gin.CreateTestContext(recTeamLive)
	cTeamLive.Request = httptest.NewRequest(http.MethodPost, "/v0/shared-live-panels/read", strings.NewReader(`{"token":"`+token+`","mode":"live"}`))
	cTeamLive.Request.Header.Set("Content-Type", "application/json")
	cTeamLive.Request.AddCookie(&http.Cookie{
		Name:  "linger_session",
		Value: strings.Repeat("ab", 32),
	})
	cTeamLive.Set("request_id", "req_team_live")
	app.readSharedLivePanel(cTeamLive)
	if recTeamLive.Code != http.StatusOK {
		t.Fatalf("expected 200 for authorized team live refresh, got %d body=%s", recTeamLive.Code, recTeamLive.Body.String())
	}
	var teamRead httpapi.ReadSharedLivePanelResponse
	_ = json.Unmarshal(recTeamLive.Body.Bytes(), &teamRead)
	if !teamRead.CanLiveRefresh || teamRead.Mode != httpapi.SharedLivePanelRespModeLive {
		t.Fatalf("expected live mode for signed-in teammate, got %+v", teamRead)
	}
}

func TestLivePanelRunRoutineRequiresApprovalAndApprovedPromptNormalizesSegments(t *testing.T) {
	t.Parallel()

	fq := newInMemLivePanelQueries()
	svc := pinnedwidget.NewServiceWithRunner(fq, func(_ context.Context, fn func(pinnedwidget.Queries) error) error {
		return fn(fq)
	}, nil, nil)
	app := &App{pinnedWidgets: svc}

	panelKind := pinnedwidget.PanelKindLivePanel
	created, err := svc.Create(context.Background(), "ten_1", "actor_1", pinnedwidget.CreateInput{
		Title:     "Ops Control",
		PanelKind: &panelKind,
		PanelSpec: &pinnedwidget.LivePanelSpec{
			Version:      1,
			TemplateKind: pinnedwidget.TemplateKindQuickActions,
			Blocks: []pinnedwidget.LivePanelBlock{
				{
					ID:    "blk_actions",
					Kind:  pinnedwidget.BlockKindActionBar,
					Title: "Actions",
					Actions: []pinnedwidget.LivePanelAction{
						{
							ID:          "act_routine",
							Label:       "Run Automation",
							ActionKind:  pinnedwidget.ActionKindRunRoutine,
							SafetyLevel: pinnedwidget.ActionSafetyReadOnly,
							RoutineID:   "rt_ops_1",
						},
						{
							ID:          "act_prompt",
							Label:       "Send Prompt",
							ActionKind:  pinnedwidget.ActionKindSendPrompt,
							SafetyLevel: pinnedwidget.ActionSafetyRequiresApproval,
							RoomID:      "room_ops_1",
							Prompt:      "Summarize production alerts",
						},
						{
							ID:          "act_skill",
							Label:       "Invoke Skill",
							ActionKind:  pinnedwidget.ActionKindInvokeSkill,
							SafetyLevel: pinnedwidget.ActionSafetyRequiresApproval,
							RoomID:      "room_ops_1",
							SkillID:     "triage-alerts",
							Prompt:      "last 24h",
						},
					},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("create panel: %v", err)
	}
	if created.PanelSpec.Blocks[0].Actions[0].SafetyLevel != pinnedwidget.ActionSafetyRequiresApproval {
		t.Fatalf("expected run_routine safety coerced to requires_approval, got %q", created.PanelSpec.Blocks[0].Actions[0].SafetyLevel)
	}

	// Simulate a legacy stored panel spec whose run_routine action still carries safety_level="read_only".
	fq.mu.Lock()
	storedRow := fq.rows[created.ID]
	var legacySpec pinnedwidget.LivePanelSpec
	_ = json.Unmarshal(storedRow.PanelSpecJson, &legacySpec)
	legacySpec.Blocks[0].Actions[0].SafetyLevel = pinnedwidget.ActionSafetyReadOnly
	storedRow.PanelSpecJson, _ = json.Marshal(legacySpec)
	fq.rows[created.ID] = storedRow
	fq.mu.Unlock()

	// Unapproved run_routine must be gated with approval_required and never execute RunNow.
	cRun, recRun := newPinnedWidgetTestContext(
		http.MethodPost,
		"/v0/tenants/ten_1/pinned-widgets/"+created.ID+"/actions/act_routine/execute",
		`{"approved":false}`,
		"ten_1", created.ID, "ten_1", "actor_1",
	)
	cRun.Params = append(cRun.Params, gin.Param{Key: "actionId", Value: "act_routine"})
	app.executeLivePanelAction(cRun)
	if recRun.Code != http.StatusOK {
		t.Fatalf("unapproved run_routine status = %d body=%s", recRun.Code, recRun.Body.String())
	}
	var runResp httpapi.LivePanelActionExecuteResponse
	_ = json.Unmarshal(recRun.Body.Bytes(), &runResp)
	if runResp.Status != httpapi.LivePanelActionExecApprovalRequired || runResp.Preview == nil {
		t.Fatalf("expected approval_required for run_routine even with legacy read_only safety, got %+v", runResp)
	}

	// Approved send_prompt and invoke_skill must pass NormalizeMessageCreateRequest with populated Segments.
	for _, actionID := range []string{"act_prompt", "act_skill"} {
		cExec, recExec := newPinnedWidgetTestContext(
			http.MethodPost,
			"/v0/tenants/ten_1/pinned-widgets/"+created.ID+"/actions/"+actionID+"/execute",
			`{"approved":true}`,
			"ten_1", created.ID, "ten_1", "actor_1",
		)
		cExec.Params = append(cExec.Params, gin.Param{Key: "actionId", Value: actionID})
		app.executeLivePanelAction(cExec)
		if recExec.Code != http.StatusOK {
			t.Fatalf("approved %s status = %d body=%s", actionID, recExec.Code, recExec.Body.String())
		}
		var execResp httpapi.LivePanelActionExecuteResponse
		_ = json.Unmarshal(recExec.Body.Bytes(), &execResp)
		if execResp.Status != httpapi.LivePanelActionExecSucceeded {
			t.Fatalf("expected succeeded for approved %s, got %+v", actionID, execResp)
		}
	}

	if got := sanitizeLivePanelTodoText("Line one\nLine two\r\n\tLine\x00three", 240); got != "Line one Line two Line three" {
		t.Fatalf("sanitizeLivePanelTodoText = %q, want %q", got, "Line one Line two Line three")
	}
}
