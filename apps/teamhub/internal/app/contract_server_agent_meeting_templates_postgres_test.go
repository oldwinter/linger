package app

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
)

type templatesPGFixture struct {
	pool       *pgxpool.Pool
	mw         *meetingworkspace.Service
	typedCards *typedcard.Service
	app        *App
	handler    http.Handler
	actor1     hidePGActorFixture
	actor2     hidePGActorFixture
}

func newTemplatesPGFixture(t *testing.T, suffix string) *templatesPGFixture {
	t.Helper()
	pool := appPostgresSuite.Pool(t)
	actor1 := seedHidePGActor(t, pool, "tpl_"+suffix+"_a1")
	actor2 := seedHidePGActor(t, pool, "tpl_"+suffix+"_a2")

	mw := meetingworkspace.New(meetingworkspace.Config{Pool: pool})
	tc := typedcard.New(pool)

	app := &App{
		cfg: config.Config{
			CORSAllowedOrigins: []string{"https://app.example.com"},
			CookieName:         "teamhub_session",
		},
		logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		cliActions:       NewCliActionRegistry(),
		typedCards:       tc,
		meetingWorkspace: mw,
		agentAuth: fakeMeetingWorkspaceAuthorizer{
			fn: func(_ context.Context, token, _ string) (agentauth.Authorization, error) {
				switch token {
				case "th_agent_tpl_pg_a1":
					return actor1.auth, nil
				case "th_agent_tpl_pg_a2":
					return actor2.auth, nil
				default:
					return agentauth.Authorization{}, agentauth.ErrCredentialInvalid
				}
			},
		},
	}
	app.registerMeetingTemplateCliActionHandlers()
	tc.RegisterDecisionExecutor(typedcard.DecisionKindCliActionConfirmation, typedcard.DecisionExecutor{
		Rerun: false,
		Run:   app.runCliActionConfirmationDecision,
	})

	return &templatesPGFixture{
		pool:       pool,
		mw:         mw,
		typedCards: tc,
		app:        app,
		handler:    app.routes(),
		actor1:     actor1,
		actor2:     actor2,
	}
}

func (f *templatesPGFixture) decisionCount(t *testing.T, tenantID string) int {
	t.Helper()
	var n int
	if err := f.pool.QueryRow(t.Context(), `SELECT count(*) FROM decisions WHERE tenant_id = $1`, tenantID).Scan(&n); err != nil {
		t.Fatalf("count decisions: %v", err)
	}
	return n
}

func TestAgentMeetingTemplatesPreferencesPostgresEndToEndLifecycle(t *testing.T) {
	t.Parallel()

	f := newTemplatesPGFixture(t, "e2e")
	ctx := t.Context()

	// 1. GET /preferences -> defaults + mpref1 token.
	wPrefs0 := doAgentMeetingRequest(f.handler, http.MethodGet, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1", "", nil)
	if wPrefs0.Code != http.StatusOK || wPrefs0.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("prefs0 = %d hdr=%q body=%s", wPrefs0.Code, wPrefs0.Header().Get("Cache-Control"), wPrefs0.Body.String())
	}
	var prefs0 teamhubagentapi.AgentMeetingWorkspacePreferences
	if err := json.Unmarshal(wPrefs0.Body.Bytes(), &prefs0); err != nil {
		t.Fatal(err)
	}
	if !prefs0.AutoSummarizeMeetings || prefs0.DefaultTemplateId != "auto" || !meetingworkspace.ValidPreferencesStateVersion(prefs0.StateVersion) {
		t.Fatalf("unexpected default prefs: %+v", prefs0)
	}

	// 2. POST /templates dry-run -> apply with CAS + operation_id -> replay -> conflict.
	createPayload := `{"slug":"weekly_eng","name_en":"Weekly Eng","name_zh_cn":"\u7814\u53d1\u5468\u4f1a","sections":[{"key":"decisions","heading_en":"Decisions","guidance":"Use {{meeting_title}}"}],"prompt_instructions":"Focus on {{attendees}}.","allowed_variables":["meeting_title","attendees"],"default_length_mode":"concise","dry_run":true}`
	wCreateDry := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1", createPayload, nil)
	if wCreateDry.Code != http.StatusOK {
		t.Fatalf("create dry-run = %d body=%s", wCreateDry.Code, wCreateDry.Body.String())
	}
	var createPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(wCreateDry.Body.Bytes(), &createPlan); err != nil {
		t.Fatal(err)
	}
	if !createPlan.DryRun || !meetingworkspace.ValidTemplateSlugStateVersion("weekly_eng", createPlan.ExpectedStateVersion) {
		t.Fatalf("unexpected create dry-run plan: %+v", createPlan)
	}

	createBody := `{"slug":"weekly_eng","name_en":"Weekly Eng","name_zh_cn":"\u7814\u53d1\u5468\u4f1a","sections":[{"key":"decisions","heading_en":"Decisions","guidance":"Use {{meeting_title}}"}],"prompt_instructions":"Focus on {{attendees}}.","allowed_variables":["meeting_title","attendees"],"default_length_mode":"concise","expected_state_version":"` + createPlan.ExpectedStateVersion + `","operation_id":"op_pg_tpl_create_1"}`
	wCreate := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1", createBody, nil)
	if wCreate.Code != http.StatusCreated {
		t.Fatalf("create apply = %d body=%s", wCreate.Code, wCreate.Body.String())
	}
	var created teamhubagentapi.AgentMeetingSummaryTemplate
	if err := json.Unmarshal(wCreate.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	if created.Id == "" || created.Slug != "weekly_eng" || created.IsBuiltin || !meetingworkspace.ValidTemplateStateVersion(created.Id, created.StateVersion) {
		t.Fatalf("unexpected created template: %+v", created)
	}

	// Idempotent replay returns exact same template ID; mismatched input returns 409 idempotency_conflict.
	wCreateReplay := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1", createBody, nil)
	if wCreateReplay.Code != http.StatusCreated {
		t.Fatalf("create replay = %d body=%s", wCreateReplay.Code, wCreateReplay.Body.String())
	}
	var replayed teamhubagentapi.AgentMeetingSummaryTemplate
	if err := json.Unmarshal(wCreateReplay.Body.Bytes(), &replayed); err != nil || replayed.Id != created.Id {
		t.Fatalf("create replay mismatch: got=%+v want id=%q err=%v", replayed, created.Id, err)
	}
	wCreateMismatch := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1",
		`{"slug":"weekly_eng","name_en":"Different Name","operation_id":"op_pg_tpl_create_1"}`, nil)
	assertHideAgentError(t, wCreateMismatch.Code, wCreateMismatch.Header(), wCreateMismatch.Body.String(), http.StatusConflict, "idempotency_conflict", "create mismatch")

	// Fresh create with stale absent slug version returns 409 version_conflict.
	wCreateStale := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1",
		`{"slug":"weekly_eng","name_en":"Dup","expected_state_version":"`+createPlan.ExpectedStateVersion+`"}`, nil)
	assertHideAgentError(t, wCreateStale.Code, wCreateStale.Header(), wCreateStale.Body.String(), http.StatusConflict, "version_conflict", "create stale slug version")

	// 3. GET /templates returns 6 built-ins + 1 custom template.
	wList := doAgentMeetingRequest(f.handler, http.MethodGet, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1", "", nil)
	if wList.Code != http.StatusOK {
		t.Fatalf("list = %d body=%s", wList.Code, wList.Body.String())
	}
	var listResp teamhubagentapi.AgentMeetingSummaryTemplateListResponse
	if err := json.Unmarshal(wList.Body.Bytes(), &listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Items) != 7 || !strings.HasPrefix(listResp.StateVersion, "mtpls1:") {
		t.Fatalf("list items=%d state_version=%q", len(listResp.Items), listResp.StateVersion)
	}

	// 4. PATCH /templates/{id} with CAS + operation_id -> replay -> stale conflict -> builtin 403.
	patchBody := `{"name_en":"Weekly Eng v2","default_length_mode":"detailed","expected_state_version":"` + created.StateVersion + `","operation_id":"op_pg_tpl_upd_1"}`
	wPatch := doAgentMeetingRequest(f.handler, http.MethodPatch, "/api/agent/v1/meetings/templates/"+created.Id, "th_agent_tpl_pg_a1", patchBody, nil)
	if wPatch.Code != http.StatusOK {
		t.Fatalf("patch = %d body=%s", wPatch.Code, wPatch.Body.String())
	}
	var updated teamhubagentapi.AgentMeetingSummaryTemplate
	if err := json.Unmarshal(wPatch.Body.Bytes(), &updated); err != nil {
		t.Fatal(err)
	}
	if updated.Name.En != "Weekly Eng v2" || updated.DefaultLengthMode != "detailed" || updated.StateVersion == created.StateVersion {
		t.Fatalf("unexpected updated template: %+v", updated)
	}
	wPatchReplay := doAgentMeetingRequest(f.handler, http.MethodPatch, "/api/agent/v1/meetings/templates/"+created.Id, "th_agent_tpl_pg_a1", patchBody, nil)
	if wPatchReplay.Code != http.StatusOK {
		t.Fatalf("patch replay = %d body=%s", wPatchReplay.Code, wPatchReplay.Body.String())
	}
	wPatchStale := doAgentMeetingRequest(f.handler, http.MethodPatch, "/api/agent/v1/meetings/templates/"+created.Id, "th_agent_tpl_pg_a1",
		`{"name_en":"Stale","expected_state_version":"`+created.StateVersion+`"}`, nil)
	assertHideAgentError(t, wPatchStale.Code, wPatchStale.Header(), wPatchStale.Body.String(), http.StatusConflict, "version_conflict", "patch stale")

	// 5. PUT /templates/{id}/favorite works on both built-in and custom templates.
	wFavBuiltin := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/templates/one_on_one/favorite", "th_agent_tpl_pg_a1",
		`{"is_favorite":true,"operation_id":"op_pg_fav_builtin"}`, nil)
	if wFavBuiltin.Code != http.StatusOK {
		t.Fatalf("fav builtin = %d body=%s", wFavBuiltin.Code, wFavBuiltin.Body.String())
	}
	var favBuiltin teamhubagentapi.AgentMeetingSummaryTemplate
	if err := json.Unmarshal(wFavBuiltin.Body.Bytes(), &favBuiltin); err != nil || !favBuiltin.IsFavorite || !favBuiltin.IsBuiltin {
		t.Fatalf("unexpected fav builtin: %+v err=%v", favBuiltin, err)
	}
	wFavCustom := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/templates/"+created.Id+"/favorite", "th_agent_tpl_pg_a1",
		`{"is_favorite":true,"expected_state_version":"`+updated.StateVersion+`","operation_id":"op_pg_fav_custom"}`, nil)
	if wFavCustom.Code != http.StatusOK {
		t.Fatalf("fav custom = %d body=%s", wFavCustom.Code, wFavCustom.Body.String())
	}
	var favCustom teamhubagentapi.AgentMeetingSummaryTemplate
	if err := json.Unmarshal(wFavCustom.Body.Bytes(), &favCustom); err != nil || !favCustom.IsFavorite {
		t.Fatalf("unexpected fav custom: %+v err=%v", favCustom, err)
	}

	// 6. PUT /preferences (refresh state version after builtin favorite touched preferences row).
	wPrefs1 := doAgentMeetingRequest(f.handler, http.MethodGet, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1", "", nil)
	var prefs1 teamhubagentapi.AgentMeetingWorkspacePreferences
	if err := json.Unmarshal(wPrefs1.Body.Bytes(), &prefs1); err != nil {
		t.Fatal(err)
	}
	prefsBody := `{"auto_summarize_meetings":false,"default_template_id":"` + created.Id + `","default_length_mode":"concise","auto_format_preference":{"instructions":"Highlight {{meeting_title}}","variables":["meeting_title"]},"self_speaker_profile":{"display_name":"Alice","default_speaker_id":"speaker_0"},"expected_state_version":"` + prefs1.StateVersion + `","operation_id":"op_pg_prefs_1"}`
	wPrefsSet := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1", prefsBody, nil)
	if wPrefsSet.Code != http.StatusOK {
		t.Fatalf("prefs set = %d body=%s", wPrefsSet.Code, wPrefsSet.Body.String())
	}
	var prefs2 teamhubagentapi.AgentMeetingWorkspacePreferences
	if err := json.Unmarshal(wPrefsSet.Body.Bytes(), &prefs2); err != nil {
		t.Fatal(err)
	}
	if prefs2.AutoSummarizeMeetings || prefs2.DefaultTemplateId != created.Id || prefs2.DefaultLengthMode != "concise" || prefs2.SelfSpeakerProfile == nil || *prefs2.SelfSpeakerProfile.DisplayName != "Alice" {
		t.Fatalf("unexpected updated prefs: %+v", prefs2)
	}
	// Clear self speaker profile cleanly.
	wPrefsClear := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1",
		`{"clear_self_speaker_profile":true,"expected_state_version":"`+prefs2.StateVersion+`"}`, nil)
	if wPrefsClear.Code != http.StatusOK {
		t.Fatalf("prefs clear self = %d body=%s", wPrefsClear.Code, wPrefsClear.Body.String())
	}
	var prefs3 teamhubagentapi.AgentMeetingWorkspacePreferences
	if err := json.Unmarshal(wPrefsClear.Body.Bytes(), &prefs3); err != nil || prefs3.SelfSpeakerProfile != nil {
		t.Fatalf("expected nil self_speaker_profile after clear: %+v err=%v", prefs3, err)
	}

	// 7. PUT & DELETE /series-defaults/{calendarSeriesId} with colon/at-sign in ID.
	seriesPath := "/api/agent/v1/meetings/series-defaults/cal:weekly@example.com"
	wSerDry := doAgentMeetingRequest(f.handler, http.MethodPut, seriesPath, "th_agent_tpl_pg_a1", `{"template_id":"`+created.Id+`","length_mode":"concise","dry_run":true}`, nil)
	if wSerDry.Code != http.StatusOK {
		t.Fatalf("series set dry-run = %d body=%s", wSerDry.Code, wSerDry.Body.String())
	}
	var serDryPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(wSerDry.Body.Bytes(), &serDryPlan); err != nil {
		t.Fatal(err)
	}
	wSerSet := doAgentMeetingRequest(f.handler, http.MethodPut, seriesPath, "th_agent_tpl_pg_a1",
		`{"template_id":"`+created.Id+`","length_mode":"concise","expected_state_version":"`+serDryPlan.ExpectedStateVersion+`","operation_id":"op_pg_ser_set_1"}`, nil)
	if wSerSet.Code != http.StatusOK {
		t.Fatalf("series set = %d body=%s", wSerSet.Code, wSerSet.Body.String())
	}
	var ser1 teamhubagentapi.AgentMeetingSeriesTemplateDefault
	if err := json.Unmarshal(wSerSet.Body.Bytes(), &ser1); err != nil || ser1.TemplateId != created.Id || ser1.CalendarSeriesId != "cal:weekly@example.com" {
		t.Fatalf("unexpected series default: %+v err=%v", ser1, err)
	}

	// Delete series default with CAS + op_id, verify replay, then 404 on second delete.
	wSerDel := doAgentMeetingRequest(f.handler, http.MethodDelete, seriesPath, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+ser1.StateVersion+`","operation_id":"op_pg_ser_del_1"}`, nil)
	if wSerDel.Code != http.StatusOK || !strings.Contains(wSerDel.Body.String(), `"deleted":true`) {
		t.Fatalf("series del = %d body=%s", wSerDel.Code, wSerDel.Body.String())
	}
	wSerDelReplay := doAgentMeetingRequest(f.handler, http.MethodDelete, seriesPath, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+ser1.StateVersion+`","operation_id":"op_pg_ser_del_1"}`, nil)
	if wSerDelReplay.Code != http.StatusOK {
		t.Fatalf("series del replay = %d body=%s", wSerDelReplay.Code, wSerDelReplay.Body.String())
	}
	wSerDelGone := doAgentMeetingRequest(f.handler, http.MethodDelete, seriesPath, "th_agent_tpl_pg_a1", `{}`, nil)
	assertHideAgentError(t, wSerDelGone.Code, wSerDelGone.Header(), wSerDelGone.Body.String(), http.StatusNotFound, "not_found", "series already deleted")

	// Re-create series default pointing at Alice's custom template so Tier C delete proves cascade cleanup!
	wSerRe := doAgentMeetingRequest(f.handler, http.MethodPut, seriesPath, "th_agent_tpl_pg_a1", `{"template_id":"`+created.Id+`"}`, nil)
	if wSerRe.Code != http.StatusOK {
		t.Fatalf("series re-create = %d body=%s", wSerRe.Code, wSerRe.Body.String())
	}

	// 8. Tier C DELETE /templates/{id}: dry-run preview -> confirmation card -> Sponsor approval -> cascade cleanup!
	wDelDry := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+created.Id, "th_agent_tpl_pg_a1", `{"dry_run":true}`, nil)
	if wDelDry.Code != http.StatusOK {
		t.Fatalf("delete dry-run = %d body=%s", wDelDry.Code, wDelDry.Body.String())
	}
	var delPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(wDelDry.Body.Bytes(), &delPlan); err != nil {
		t.Fatal(err)
	}
	if !delPlan.RequiresConfirmation || delPlan.AffectedCount != 3 || f.decisionCount(t, f.actor1.tenantID) != 0 {
		t.Fatalf("unexpected delete dry-run plan=%+v decisions=%d", delPlan, f.decisionCount(t, f.actor1.tenantID))
	}

	wDelCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+created.Id, "th_agent_tpl_pg_a1",
		`{"rationale":"Retire weekly eng template","expected_state_version":"`+delPlan.ExpectedStateVersion+`","operation_id":"op_pg_tpl_del_1"}`, nil)
	if wDelCard.Code != http.StatusOK {
		t.Fatalf("delete create card = %d body=%s", wDelCard.Code, wDelCard.Body.String())
	}
	receipt := decodePendingConfirmation(t, wDelCard.Body.Bytes())
	if receipt.ActionCode != cliActionCodeMeetingsTemplatesDelete || f.decisionCount(t, f.actor1.tenantID) != 1 {
		t.Fatalf("unexpected receipt=%+v decisions=%d", receipt, f.decisionCount(t, f.actor1.tenantID))
	}

	if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, receipt.ApprovalRequestID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve): %v", err)
	}
	if _, err := f.typedCards.RunDecision(ctx, receipt.ApprovalRequestID); err != nil {
		t.Fatalf("RunDecision: %v", err)
	}

	// Verify template deleted, preferences reset default_template_id to "auto", and series default cascaded away.
	wAfterList := doAgentMeetingRequest(f.handler, http.MethodGet, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1", "", nil)
	var afterList teamhubagentapi.AgentMeetingSummaryTemplateListResponse
	if err := json.Unmarshal(wAfterList.Body.Bytes(), &afterList); err != nil {
		t.Fatal(err)
	}
	if len(afterList.Items) != 6 || len(afterList.SeriesDefaults) != 0 {
		t.Fatalf("expected 6 builtins and 0 series defaults after delete: items=%d series=%d", len(afterList.Items), len(afterList.SeriesDefaults))
	}
	wAfterPrefs := doAgentMeetingRequest(f.handler, http.MethodGet, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1", "", nil)
	var afterPrefs teamhubagentapi.AgentMeetingWorkspacePreferences
	if err := json.Unmarshal(wAfterPrefs.Body.Bytes(), &afterPrefs); err != nil {
		t.Fatal(err)
	}
	if afterPrefs.DefaultTemplateId != "auto" {
		t.Fatalf("expected default_template_id reset to auto after template deletion, got %q", afterPrefs.DefaultTemplateId)
	}
}

func TestAgentMeetingTemplatesPostgresIsolationEnterpriseTOCTOUAndReplay3226(t *testing.T) {
	t.Parallel()

	f := newTemplatesPGFixture(t, "sec")
	ctx := t.Context()

	// Create 3 custom templates for Alice: one for cross-tenant + enterprise, one for TOCTOU drift, one for #3226 replay + concurrency.
	createTpl := func(slug string) teamhubagentapi.AgentMeetingSummaryTemplate {
		t.Helper()
		w := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1",
			`{"slug":"`+slug+`","name_en":"Template `+slug+`"}`, nil)
		if w.Code != http.StatusCreated {
			t.Fatalf("create %s = %d %s", slug, w.Code, w.Body.String())
		}
		var out teamhubagentapi.AgentMeetingSummaryTemplate
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	tplIso := createTpl("iso_tpl")
	tplDrift := createTpl("drift_tpl")
	tpl3226 := createTpl("replay_tpl")
	tplConc := createTpl("conc_tpl")

	// 1. Cross-tenant isolation (Bob cannot access or reference Alice's template; zero existence oracle).
	for _, tc := range []struct {
		method string
		path   string
		body   string
		want   int
	}{
		{http.MethodPatch, "/api/agent/v1/meetings/templates/" + tplIso.Id, `{"name_en":"Hijack"}`, http.StatusNotFound},
		{http.MethodPut, "/api/agent/v1/meetings/templates/" + tplIso.Id + "/favorite", `{"is_favorite":true}`, http.StatusNotFound},
		{http.MethodDelete, "/api/agent/v1/meetings/templates/" + tplIso.Id, `{}`, http.StatusNotFound},
		{http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_bob", `{"template_id":"` + tplIso.Id + `"}`, http.StatusNotFound},
		{http.MethodPut, "/api/agent/v1/meetings/preferences", `{"default_template_id":"` + tplIso.Id + `"}`, http.StatusBadRequest},
	} {
		w := doAgentMeetingRequest(f.handler, tc.method, tc.path, "th_agent_tpl_pg_a2", tc.body, nil)
		if w.Code != tc.want {
			t.Fatalf("cross-tenant %s %s = %d, want %d body=%s", tc.method, tc.path, w.Code, tc.want, w.Body.String())
		}
	}

	// 2. Enterprise membership suspension & offboarding blocks reads, writes, AND approved Tier C deletion.
	orgID := "org_tpl_sec_1"
	memID := "em_tpl_sec_a1"
	if _, err := f.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status) VALUES ($1, $2, 'org-tpl-sec', 'Org Tpl Sec', 'active')`, orgID, f.actor1.tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES ($1, $2, $3, $4, $5, 'member', 'active', true)`,
		memID, orgID, f.actor1.tenantID, f.actor1.accountID, f.actor1.humanActorID); err != nil {
		t.Fatal(err)
	}
	// Open a Tier C delete card while Alice is active, then suspend/offboard Alice before execution.
	wEntCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplIso.Id, "th_agent_tpl_pg_a1", `{"operation_id":"op_pg_ent_del"}`, nil)
	if wEntCard.Code != http.StatusOK {
		t.Fatalf("ent card = %d %s", wEntCard.Code, wEntCard.Body.String())
	}
	entReceipt := decodePendingConfirmation(t, wEntCard.Body.Bytes())

	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'suspended' WHERE id = $1`, memID); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/agent/v1/meetings/preferences", ""},
		{http.MethodGet, "/api/agent/v1/meetings/templates", ""},
		{http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":false}`},
		{http.MethodPatch, "/api/agent/v1/meetings/templates/" + tplIso.Id, `{"name_en":"Blocked"}`},
	} {
		w := doAgentMeetingRequest(f.handler, tc.method, tc.path, "th_agent_tpl_pg_a1", tc.body, nil)
		assertHideAgentError(t, w.Code, w.Header(), w.Body.String(), http.StatusForbidden, "operation_forbidden", "suspended "+tc.method+" "+tc.path)
	}
	// Even if Sponsor approves the previously-opened card while offboarded, execution fails closed and template survives!
	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'offboarded', seat_occupied = false, offboarded_at = now() WHERE id = $1`, memID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, entReceipt.ApprovalRequestID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve while offboarded): %v", err)
	}
	if _, err := f.typedCards.RunDecision(ctx, entReceipt.ApprovalRequestID); err != nil {
		t.Fatalf("RunDecision(offboarded): %v", err)
	}
	// Restore Alice to active and confirm tplIso survived intact!
	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'active', seat_occupied = true, offboarded_at = NULL WHERE id = $1`, memID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplIso.Id); err != nil {
		t.Fatalf("template should have survived offboarded execution attempt: %v", err)
	}

	// 3. Tier C TOCTOU drift: editing template after confirmation card creation causes approval execution to fail closed with 0 deletions.
	wDriftCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplDrift.Id, "th_agent_tpl_pg_a1", `{"operation_id":"op_pg_drift_del"}`, nil)
	if wDriftCard.Code != http.StatusOK {
		t.Fatalf("drift card = %d %s", wDriftCard.Code, wDriftCard.Body.String())
	}
	driftReceipt := decodePendingConfirmation(t, wDriftCard.Body.Bytes())
	// Mutate template concurrently before Sponsor approves.
	wMutate := doAgentMeetingRequest(f.handler, http.MethodPatch, "/api/agent/v1/meetings/templates/"+tplDrift.Id, "th_agent_tpl_pg_a1", `{"name_en":"Edited Before Approval"}`, nil)
	if wMutate.Code != http.StatusOK {
		t.Fatalf("concurrent mutate = %d %s", wMutate.Code, wMutate.Body.String())
	}
	if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, driftReceipt.ApprovalRequestID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(drift): %v", err)
	}
	if _, err := f.typedCards.RunDecision(ctx, driftReceipt.ApprovalRequestID); err != nil {
		t.Fatalf("RunDecision(drift): %v", err)
	}
	inspDrift, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplDrift.Id)
	if err != nil || inspDrift.Template.Name.En != "Edited Before Approval" {
		t.Fatalf("drifted template must survive TOCTOU conflict intact: insp=%+v err=%v", inspDrift, err)
	}

	// 4. #3226 replay-before-live-state & before-builtin check on real PG17.
	del3226Body := `{"rationale":"Cleanup old format","expected_state_version":"` + tpl3226.StateVersion + `","operation_id":"op_pg_3226_1"}`
	w3226First := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tpl3226.Id, "th_agent_tpl_pg_a1", del3226Body, nil)
	if w3226First.Code != http.StatusOK {
		t.Fatalf("3226 first = %d %s", w3226First.Code, w3226First.Body.String())
	}
	r3226 := decodePendingConfirmation(t, w3226First.Body.Bytes())
	// Out-of-band UI delete of template while card is pending: identical pending retry MUST still replay 200 original receipt!
	if err := f.mw.DeleteTemplate(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl3226.Id); err != nil {
		t.Fatalf("out-of-band UI delete tpl3226: %v", err)
	}
	w3226Replay := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tpl3226.Id, "th_agent_tpl_pg_a1", del3226Body, nil)
	if w3226Replay.Code != http.StatusOK {
		t.Fatalf("3226 replay after delete = %d %s", w3226Replay.Code, w3226Replay.Body.String())
	}
	r3226Replay := decodePendingConfirmation(t, w3226Replay.Body.Bytes())
	if r3226Replay.ApprovalRequestID != r3226.ApprovalRequestID {
		t.Fatalf("3226 replay id=%q want %q", r3226Replay.ApprovalRequestID, r3226.ApprovalRequestID)
	}
	// Mismatched rationale with same operation_id returns 409 idempotency_conflict (not 404).
	w3226Mismatch := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tpl3226.Id, "th_agent_tpl_pg_a1",
		`{"rationale":"Altered rationale","expected_state_version":"`+tpl3226.StateVersion+`","operation_id":"op_pg_3226_1"}`, nil)
	assertHideAgentError(t, w3226Mismatch.Code, w3226Mismatch.Header(), w3226Mismatch.Body.String(), http.StatusConflict, "idempotency_conflict", "3226 mismatch")

	// Cross-tier Tier B -> Tier C collision runs BEFORE built-in template check (returns 409 idempotency_conflict, not 403).
	wTierB := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1",
		`{"auto_summarize_meetings":false,"operation_id":"op_pg_cross_tier_1"}`, nil)
	if wTierB.Code != http.StatusOK {
		t.Fatalf("tier B prefs = %d %s", wTierB.Code, wTierB.Body.String())
	}
	wCrossTierBuiltin := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/one_on_one", "th_agent_tpl_pg_a1",
		`{"operation_id":"op_pg_cross_tier_1"}`, nil)
	assertHideAgentError(t, wCrossTierBuiltin.Code, wCrossTierBuiltin.Header(), wCrossTierBuiltin.Body.String(), http.StatusConflict, "idempotency_conflict", "cross-tier before builtin")

	// Deny card -> identical retry returns 409 conflict without opening duplicate card.
	beforeDenyCount := f.decisionCount(t, f.actor1.tenantID)
	if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, r3226.ApprovalRequestID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "deny",
		Comment:         "Keep template",
	}); err != nil {
		t.Fatalf("DecideDecision(deny): %v", err)
	}
	w3226AfterDeny := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tpl3226.Id, "th_agent_tpl_pg_a1", del3226Body, nil)
	assertHideAgentError(t, w3226AfterDeny.Code, w3226AfterDeny.Header(), w3226AfterDeny.Body.String(), http.StatusConflict, "conflict", "retry after deny")
	if f.decisionCount(t, f.actor1.tenantID) != beforeDenyCount {
		t.Fatal("denied retry unexpectedly created a duplicate decision")
	}

	// 5. Concurrent 8-goroutine retry storm on Tier C DELETE creates exactly 1 decision.
	beforeConc := f.decisionCount(t, f.actor1.tenantID)
	concBody := `{"expected_state_version":"` + tplConc.StateVersion + `","rationale":"Concurrent storm","operation_id":"op_pg_conc_tpl_1"}`
	start := make(chan struct{})
	const workers = 8
	ids := make([]string, workers)
	errs := make([]string, workers)
	var wg sync.WaitGroup
	for i := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-start
			w := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplConc.Id, "th_agent_tpl_pg_a1", concBody, nil)
			if w.Code != http.StatusOK {
				errs[idx] = fmt.Sprintf("worker %d status=%d body=%s", idx, w.Code, w.Body.String())
				return
			}
			var r CliPendingConfirmationResponse
			if err := json.Unmarshal(w.Body.Bytes(), &r); err != nil {
				errs[idx] = fmt.Sprintf("worker %d decode=%v", idx, err)
				return
			}
			ids[idx] = r.ApprovalRequestID
		}(i)
	}
	close(start)
	wg.Wait()
	for _, e := range errs {
		if e != "" {
			t.Fatal(e)
		}
	}
	if got := f.decisionCount(t, f.actor1.tenantID); got != beforeConc+1 {
		t.Fatalf("concurrent storm decisions=%d, want %d", got, beforeConc+1)
	}
	for i, id := range ids {
		if id == "" || id != ids[0] {
			t.Fatalf("worker %d got approval_request_id=%q, want %q", i, id, ids[0])
		}
	}
}
