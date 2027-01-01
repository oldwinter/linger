package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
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

func (f *templatesPGFixture) seedCaptureAndSummaryConfig(t *testing.T, actor hidePGActorFixture, captureID, templateID string) {
	t.Helper()
	ctx := t.Context()
	vsID := "vs_" + captureID
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO voice_sessions (id, tenant_id, room_id, created_by_actor_id, status, purpose, provider_room_name, participant_identity, closed_at)
		VALUES ($1, $2, $3, $4, 'closed', 'hardware_control', $5, $6, now())
	`, vsID, actor.tenantID, actor.roomID, actor.humanActorID, "vroom-"+captureID, "vp-"+captureID); err != nil {
		t.Fatalf("insert voice_session %s: %v", vsID, err)
	}
	if _, err := f.pool.Exec(ctx, `
		INSERT INTO capture_sessions (
			id, tenant_id, room_id, created_by_actor_id, status, voice_session_id,
			requested_transcript_start_offset_ms, transcript_start_offset_ms, transcript_end_offset_ms
		) VALUES ($1, $2, $3, $4, 'finalized', $5, 0, 0, 60000)
	`, captureID, actor.tenantID, actor.roomID, actor.humanActorID, vsID); err != nil {
		t.Fatalf("insert capture_session %s: %v", captureID, err)
	}
	if templateID != "" {
		if _, err := f.pool.Exec(ctx, `
			INSERT INTO public.meeting_summary_configs (tenant_id, owner_actor_id, capture_session_id, template_id, length_mode)
			VALUES ($1, $2, $3, $4, 'concise')
		`, actor.tenantID, actor.humanActorID, captureID, templateID); err != nil {
			t.Fatalf("insert meeting_summary_configs %s: %v", captureID, err)
		}
	}
}

func (f *templatesPGFixture) summaryConfigTemplateID(t *testing.T, actor hidePGActorFixture, captureID string) *string {
	t.Helper()
	var tplID *string
	if err := f.pool.QueryRow(t.Context(), `
		SELECT template_id
		FROM public.meeting_summary_configs
		WHERE tenant_id = $1 AND owner_actor_id = $2 AND capture_session_id = $3
	`, actor.tenantID, actor.humanActorID, captureID).Scan(&tplID); err != nil {
		t.Fatalf("read meeting_summary_configs %s: %v", captureID, err)
	}
	return tplID
}

func (f *templatesPGFixture) readDecisionStatusAndResult(t *testing.T, decisionID string) (string, string) {
	t.Helper()
	var status, resultText string
	if err := f.pool.QueryRow(t.Context(), `
		SELECT status, COALESCE(result::text, '')
		FROM decisions
		WHERE id = $1
	`, decisionID).Scan(&status, &resultText); err != nil {
		t.Fatalf("read decision %s: %v", decisionID, err)
	}
	return status, resultText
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

	// Re-create series default AND attach a per-meeting summary config referencing Alice's custom template so Tier C delete proves full cascade preview + cleanup!
	wSerRe := doAgentMeetingRequest(f.handler, http.MethodPut, seriesPath, "th_agent_tpl_pg_a1", `{"template_id":"`+created.Id+`"}`, nil)
	if wSerRe.Code != http.StatusOK {
		t.Fatalf("series re-create = %d body=%s", wSerRe.Code, wSerRe.Body.String())
	}
	f.seedCaptureAndSummaryConfig(t, f.actor1, "cap_pg_tpl_e2e_1", created.Id)

	// 8. Tier C DELETE /templates/{id}: dry-run preview -> confirmation card -> Sponsor approval -> cascade cleanup!
	wDelDry := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+created.Id, "th_agent_tpl_pg_a1", `{"dry_run":true}`, nil)
	if wDelDry.Code != http.StatusOK {
		t.Fatalf("delete dry-run = %d body=%s", wDelDry.Code, wDelDry.Body.String())
	}
	var delPlan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(wDelDry.Body.Bytes(), &delPlan); err != nil {
		t.Fatal(err)
	}
	if !delPlan.RequiresConfirmation || delPlan.AffectedCount != 4 || !strings.Contains(delPlan.FrozenDiff.Summary, "resets 1 summary config(s)") || f.decisionCount(t, f.actor1.tenantID) != 0 {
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

	// Verify template deleted, preferences reset default_template_id to "auto", series default cascaded away, summary_config reset to NULL, and decision result reports exact cascade counts.
	decStatus, decResult := f.readDecisionStatusAndResult(t, receipt.ApprovalRequestID)
	var parsedDecResult struct {
		Data struct {
			Deleted               bool `json:"deleted"`
			DefaultReset          bool `json:"default_reset"`
			SeriesDefaultsRemoved int  `json:"series_defaults_removed"`
			SummaryConfigsReset   int  `json:"summary_configs_reset"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(decResult), &parsedDecResult); err != nil {
		t.Fatalf("decode decision result %q: %v", decResult, err)
	}
	if decStatus != "succeeded" || !parsedDecResult.Data.Deleted || !parsedDecResult.Data.DefaultReset || parsedDecResult.Data.SeriesDefaultsRemoved != 1 || parsedDecResult.Data.SummaryConfigsReset != 1 {
		t.Fatalf("unexpected decision status=%q parsed=%+v raw=%s", decStatus, parsedDecResult, decResult)
	}
	if gotTpl := f.summaryConfigTemplateID(t, f.actor1, "cap_pg_tpl_e2e_1"); gotTpl != nil {
		t.Fatalf("expected meeting_summary_configs.template_id = NULL after delete, got %q", *gotTpl)
	}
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

	// 2. Enterprise membership lifecycle parity: active & invited ALLOWED (matching /v0/*), suspended & offboarded DENIED (403 + approval execution fail-closed).
	orgID := "org_tpl_sec_1"
	memID := "em_tpl_sec_a1"
	if _, err := f.pool.Exec(ctx, `INSERT INTO enterprise_organizations (id, tenant_id, slug, display_name, status) VALUES ($1, $2, 'org-tpl-sec', 'Org Tpl Sec', 'active')`, orgID, f.actor1.tenantID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(ctx, `INSERT INTO enterprise_memberships (id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES ($1, $2, $3, $4, $5, 'member', 'active', true)`,
		memID, orgID, f.actor1.tenantID, f.actor1.accountID, f.actor1.humanActorID); err != nil {
		t.Fatal(err)
	}
	// Verify 'invited' enterprise members retain full parity with /v0/* across reads and writes.
	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'invited' WHERE id = $1`, memID); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/agent/v1/meetings/preferences", ""},
		{http.MethodGet, "/api/agent/v1/meetings/templates", ""},
		{http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":true}`},
		{http.MethodPatch, "/api/agent/v1/meetings/templates/" + tplIso.Id, `{"name_en":"Invited Member Edit"}`},
	} {
		w := doAgentMeetingRequest(f.handler, tc.method, tc.path, "th_agent_tpl_pg_a1", tc.body, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("invited member %s %s = %d, want 200 body=%s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
	// Restore to active, open a Tier C delete card, then verify suspended and offboarded block access and fail-closed approval execution.
	if _, err := f.pool.Exec(ctx, `UPDATE enterprise_memberships SET status = 'active' WHERE id = $1`, memID); err != nil {
		t.Fatal(err)
	}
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
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/agent/v1/meetings/preferences", ""},
		{http.MethodPut, "/api/agent/v1/meetings/preferences", `{"auto_summarize_meetings":false}`},
	} {
		w := doAgentMeetingRequest(f.handler, tc.method, tc.path, "th_agent_tpl_pg_a1", tc.body, nil)
		assertHideAgentError(t, w.Code, w.Header(), w.Body.String(), http.StatusForbidden, "operation_forbidden", "offboarded "+tc.method+" "+tc.path)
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

func TestAgentMeetingTemplatesPostgresDeleteCascadeDriftTOCTOU(t *testing.T) {
	t.Parallel()

	f := newTemplatesPGFixture(t, "casdrift")
	ctx := t.Context()

	createTpl := func(slug string) teamhubagentapi.AgentMeetingSummaryTemplate {
		t.Helper()
		w := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1",
			`{"slug":"`+slug+`","name_en":"Cascade `+slug+`"}`, nil)
		if w.Code != http.StatusCreated {
			t.Fatalf("create %s = %d %s", slug, w.Code, w.Body.String())
		}
		var out teamhubagentapi.AgentMeetingSummaryTemplate
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	approveAndRun := func(decisionID string) (string, string) {
		t.Helper()
		if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, decisionID, typedcard.DecisionAnswerCommand{
			ExpectedVersion: 1,
			Decision:        "approve",
		}); err != nil {
			t.Fatalf("DecideDecision(%s): %v", decisionID, err)
		}
		if _, err := f.typedCards.RunDecision(ctx, decisionID); err != nil {
			t.Fatalf("RunDecision(%s): %v", decisionID, err)
		}
		return f.readDecisionStatusAndResult(t, decisionID)
	}

	// Case 1: Setting default_template_id AFTER card creation (template row mtpl1 unchanged) -> state_conflict, 0 deletions/resets.
	tplPref := createTpl("cas_pref_drift")
	wPrefCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplPref.Id, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+tplPref.StateVersion+`","operation_id":"op_cas_pref_1"}`, nil)
	if wPrefCard.Code != http.StatusOK {
		t.Fatalf("pref drift card = %d %s", wPrefCard.Code, wPrefCard.Body.String())
	}
	prefReceipt := decodePendingConfirmation(t, wPrefCard.Body.Bytes())
	wSetDefault := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/preferences", "th_agent_tpl_pg_a1",
		`{"default_template_id":"`+tplPref.Id+`"}`, nil)
	if wSetDefault.Code != http.StatusOK {
		t.Fatalf("set default_template_id = %d %s", wSetDefault.Code, wSetDefault.Body.String())
	}
	inspPrefBefore, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplPref.Id)
	if err != nil || inspPrefBefore.StateVersion != tplPref.StateVersion {
		t.Fatalf("expected mtpl1 unchanged before approval: got=%q want=%q err=%v", inspPrefBefore.StateVersion, tplPref.StateVersion, err)
	}
	statusPref, resPref := approveAndRun(prefReceipt.ApprovalRequestID)
	if statusPref != "failed" || !strings.Contains(resPref, "state_conflict") {
		t.Fatalf("pref drift approval status=%q result=%s, want failed state_conflict", statusPref, resPref)
	}
	if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplPref.Id); err != nil {
		t.Fatalf("template deleted despite preference default drift: %v", err)
	}
	prefsAfter, err := f.mw.GetPreferencesAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID)
	if err != nil || prefsAfter.DefaultTemplateID != tplPref.Id {
		t.Fatalf("default_template_id unexpectedly reset after conflict: prefs=%+v err=%v", prefsAfter, err)
	}

	// Case 2: Adding a referencing series_default AFTER card creation (mtpl1 unchanged) -> state_conflict, 0 deletions/resets.
	tplSeries := createTpl("cas_series_drift")
	wSerCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplSeries.Id, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+tplSeries.StateVersion+`","operation_id":"op_cas_ser_1"}`, nil)
	if wSerCard.Code != http.StatusOK {
		t.Fatalf("series drift card = %d %s", wSerCard.Code, wSerCard.Body.String())
	}
	serReceipt := decodePendingConfirmation(t, wSerCard.Body.Bytes())
	wAddSeries := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_cas_drift_1", "th_agent_tpl_pg_a1",
		`{"template_id":"`+tplSeries.Id+`","length_mode":"concise"}`, nil)
	if wAddSeries.Code != http.StatusOK {
		t.Fatalf("add series default = %d %s", wAddSeries.Code, wAddSeries.Body.String())
	}
	inspSerBefore, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplSeries.Id)
	if err != nil || inspSerBefore.StateVersion != tplSeries.StateVersion {
		t.Fatalf("expected mtpl1 unchanged before approval: got=%q want=%q err=%v", inspSerBefore.StateVersion, tplSeries.StateVersion, err)
	}
	statusSer, resSer := approveAndRun(serReceipt.ApprovalRequestID)
	if statusSer != "failed" || !strings.Contains(resSer, "state_conflict") {
		t.Fatalf("series drift approval status=%q result=%s, want failed state_conflict", statusSer, resSer)
	}
	if inspSerAfter, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplSeries.Id); err != nil || inspSerAfter.SeriesDefaultCount != 1 {
		t.Fatalf("template or series default mutated despite drift: insp=%+v err=%v", inspSerAfter, err)
	}

	// Case 2b: Removing a referencing series_default AFTER card creation (mtpl1 unchanged) -> state_conflict, 0 deletions.
	wSerRemCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplSeries.Id, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+tplSeries.StateVersion+`","operation_id":"op_cas_ser_rem_1"}`, nil)
	if wSerRemCard.Code != http.StatusOK {
		t.Fatalf("series remove drift card = %d %s", wSerRemCard.Code, wSerRemCard.Body.String())
	}
	serRemReceipt := decodePendingConfirmation(t, wSerRemCard.Body.Bytes())
	wDelSeries := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/series-defaults/cal_cas_drift_1", "th_agent_tpl_pg_a1", `{}`, nil)
	if wDelSeries.Code != http.StatusOK {
		t.Fatalf("remove series default = %d %s", wDelSeries.Code, wDelSeries.Body.String())
	}
	statusSerRem, resSerRem := approveAndRun(serRemReceipt.ApprovalRequestID)
	if statusSerRem != "failed" || !strings.Contains(resSerRem, "state_conflict") {
		t.Fatalf("series remove drift approval status=%q result=%s, want failed state_conflict", statusSerRem, resSerRem)
	}
	if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplSeries.Id); err != nil {
		t.Fatalf("template deleted despite series default removal drift: %v", err)
	}

	// Case 3: Binding a per-meeting summary_config AFTER card creation (mtpl1 unchanged) -> state_conflict, 0 deletions/resets.
	tplSummary := createTpl("cas_summary_drift")
	wSumCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplSummary.Id, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+tplSummary.StateVersion+`","operation_id":"op_cas_sum_1"}`, nil)
	if wSumCard.Code != http.StatusOK {
		t.Fatalf("summary drift card = %d %s", wSumCard.Code, wSumCard.Body.String())
	}
	sumReceipt := decodePendingConfirmation(t, wSumCard.Body.Bytes())
	f.seedCaptureAndSummaryConfig(t, f.actor1, "cap_pg_cas_drift_1", tplSummary.Id)
	inspSumBefore, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplSummary.Id)
	if err != nil || inspSumBefore.StateVersion != tplSummary.StateVersion || inspSumBefore.SummaryConfigCount != 1 {
		t.Fatalf("expected mtpl1 unchanged and summary_config=1: insp=%+v err=%v", inspSumBefore, err)
	}
	statusSum, resSum := approveAndRun(sumReceipt.ApprovalRequestID)
	if statusSum != "failed" || !strings.Contains(resSum, "state_conflict") {
		t.Fatalf("summary drift approval status=%q result=%s, want failed state_conflict", statusSum, resSum)
	}
	if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplSummary.Id); err != nil {
		t.Fatalf("template deleted despite summary_config drift: %v", err)
	}
	if gotTpl := f.summaryConfigTemplateID(t, f.actor1, "cap_pg_cas_drift_1"); gotTpl == nil || *gotTpl != tplSummary.Id {
		t.Fatalf("summary_config.template_id unexpectedly reset after conflict: got=%v want=%q", gotTpl, tplSummary.Id)
	}

	// Case 4 (P3): Replaying pending delete card by operation_id AFTER cascade drift still replays the original card (#3226)
	// AND approval of that replayed card still fails closed with state_conflict and 0 deletions/resets.
	tplReplay := createTpl("cas_replay_drift")
	replayBody := `{"rationale":"Retire unused format","expected_state_version":"` + tplReplay.StateVersion + `","operation_id":"op_cas_replay_1"}`
	beforeDecisions := f.decisionCount(t, f.actor1.tenantID)
	wRep1 := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplReplay.Id, "th_agent_tpl_pg_a1", replayBody, nil)
	if wRep1.Code != http.StatusOK {
		t.Fatalf("replay drift initial = %d %s", wRep1.Code, wRep1.Body.String())
	}
	rep1 := decodePendingConfirmation(t, wRep1.Body.Bytes())
	// Mutate cascade impact (add series default) without touching template row.
	wAddRepSer := doAgentMeetingRequest(f.handler, http.MethodPut, "/api/agent/v1/meetings/series-defaults/cal_cas_rep_1", "th_agent_tpl_pg_a1",
		`{"template_id":"`+tplReplay.Id+`"}`, nil)
	if wAddRepSer.Code != http.StatusOK {
		t.Fatalf("add series for replay drift = %d %s", wAddRepSer.Code, wAddRepSer.Body.String())
	}
	// Identical retry replays pending receipt (200 OK, same decision ID, 0 duplicate cards).
	wRep2 := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplReplay.Id, "th_agent_tpl_pg_a1", replayBody, nil)
	if wRep2.Code != http.StatusOK {
		t.Fatalf("replay after cascade drift = %d %s", wRep2.Code, wRep2.Body.String())
	}
	rep2 := decodePendingConfirmation(t, wRep2.Body.Bytes())
	if rep2.ApprovalRequestID != rep1.ApprovalRequestID || f.decisionCount(t, f.actor1.tenantID) != beforeDecisions+1 {
		t.Fatalf("expected identical replayed card without duplicate: rep1=%+v rep2=%+v decisions=%d", rep1, rep2, f.decisionCount(t, f.actor1.tenantID))
	}
	// Approving the replayed card MUST fail closed because it freezes the pre-drift ExpectedCascadeDigest!
	statusRep, resRep := approveAndRun(rep2.ApprovalRequestID)
	if statusRep != "failed" || !strings.Contains(resRep, "state_conflict") {
		t.Fatalf("replayed card approval status=%q result=%s, want failed state_conflict", statusRep, resRep)
	}
	if inspRepAfter, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplReplay.Id); err != nil || inspRepAfter.SeriesDefaultCount != 1 {
		t.Fatalf("replayed drifted card unexpectedly mutated template or series default: insp=%+v err=%v", inspRepAfter, err)
	}
}

func TestAgentMeetingTemplatesPostgresConcurrentV0WritersSerialization(t *testing.T) {
	t.Parallel()

	f := newTemplatesPGFixture(t, "v0race")
	ctx := t.Context()

	createTpl := func(slug string) meetingworkspace.Template {
		t.Helper()
		tpl, err := f.mw.CreateTemplate(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.CreateTemplateInput{
			Slug:   slug,
			NameEn: "Race " + slug,
		})
		if err != nil {
			t.Fatalf("CreateTemplate(%s): %v", slug, err)
		}
		return tpl
	}

	// Part A: 12 rounds of concurrent v0 PutSeriesDefault vs DeleteTemplateAgent.
	// Every round MUST linearize cleanly to either:
	//   (1) PutSeriesDefault first -> DeleteTemplateAgent fails with ErrVersionConflict and 0 deletions (series default survives), OR
	//   (2) DeleteTemplateAgent first (0 series defaults deleted) -> PutSeriesDefault fails with ErrNotFound.
	// A committed series default is NEVER silently deleted.
	for i := range 12 {
		tpl := createTpl(fmt.Sprintf("race_put_%d", i))
		insp, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID)
		if err != nil {
			t.Fatal(err)
		}
		seriesID := fmt.Sprintf("cal_v0_race_put_%d", i)

		start := make(chan struct{})
		var (
			putErr error
			delRes meetingworkspace.TemplateDeleteResult
			delErr error
			wg     sync.WaitGroup
		)
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, putErr = f.mw.PutSeriesDefault(ctx, f.actor1.tenantID, f.actor1.humanActorID, seriesID, tpl.ID, "concise")
		}()
		go func() {
			defer wg.Done()
			<-start
			delRes, delErr = f.mw.DeleteTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID, insp.StateVersion, insp.CascadeDigest)
		}()
		close(start)
		wg.Wait()

		switch {
		case putErr == nil && errors.Is(delErr, meetingworkspace.ErrVersionConflict):
			// PutSeriesDefault won first -> template and series default MUST both survive.
			if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID); err != nil {
				t.Fatalf("round %d: template disappeared after ErrVersionConflict: %v", i, err)
			}
			def, err := f.mw.InspectSeriesDefaultAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, seriesID)
			if err != nil || def == nil || def.TemplateID != tpl.ID {
				t.Fatalf("round %d: committed series default lost after conflict: def=%+v err=%v", i, def, err)
			}
		case delErr == nil && errors.Is(putErr, meetingworkspace.ErrNotFound):
			// DeleteTemplateAgent won first -> 0 series defaults deleted and PutSeriesDefault saw ErrNotFound.
			if delRes.SeriesDefaultsRemoved != 0 || delRes.DefaultReset || delRes.SummaryConfigsReset != 0 {
				t.Fatalf("round %d: unexpected cascade counts when delete won first: %+v", i, delRes)
			}
			def, err := f.mw.InspectSeriesDefaultAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, seriesID)
			if err != nil || def != nil {
				t.Fatalf("round %d: orphan series default persisted after delete won: def=%+v err=%v", i, def, err)
			}
		default:
			t.Fatalf("round %d: non-linearizable outcome putErr=%v delErr=%v delRes=%+v", i, putErr, delErr, delRes)
		}
	}

	// Part B: 8 rounds of 3-way concurrent storm: v0 UpdatePreferences + v0 DeleteSeriesDefault + DeleteTemplateAgent.
	// Proves strict total lock order (zero deadlocks, zero phantoms).
	for i := range 8 {
		tpl := createTpl(fmt.Sprintf("race_storm_%d", i))
		seriesID := fmt.Sprintf("cal_v0_storm_%d", i)
		if _, err := f.mw.PutSeriesDefault(ctx, f.actor1.tenantID, f.actor1.humanActorID, seriesID, tpl.ID, "standard"); err != nil {
			t.Fatalf("seed storm series %d: %v", i, err)
		}
		insp, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID)
		if err != nil || insp.SeriesDefaultCount != 1 {
			t.Fatalf("inspect storm %d: insp=%+v err=%v", i, insp, err)
		}

		start := make(chan struct{})
		var (
			prefErr   error
			delSerErr error
			delTplRes meetingworkspace.TemplateDeleteResult
			delTplErr error
			wg        sync.WaitGroup
		)
		tplIDCopy := tpl.ID
		wg.Add(3)
		go func() {
			defer wg.Done()
			<-start
			_, prefErr = f.mw.UpdatePreferences(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.UpdatePreferencesInput{
				DefaultTemplateID: &tplIDCopy,
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			delSerErr = f.mw.DeleteSeriesDefault(ctx, f.actor1.tenantID, f.actor1.humanActorID, seriesID)
		}()
		go func() {
			defer wg.Done()
			<-start
			delTplRes, delTplErr = f.mw.DeleteTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID, insp.StateVersion, insp.CascadeDigest)
		}()
		close(start)
		wg.Wait()

		if delTplErr == nil {
			if delTplRes.DefaultReset || delTplRes.SeriesDefaultsRemoved != 1 || delTplRes.SummaryConfigsReset != 0 {
				t.Fatalf("storm %d: unexpected cascade counts when delete won: %+v", i, delTplRes)
			}
			if !errors.Is(prefErr, meetingworkspace.ErrInvalidInput) {
				t.Fatalf("storm %d: UpdatePreferences should fail with ErrInvalidInput after delete, got %v", i, prefErr)
			}
			if !errors.Is(delSerErr, meetingworkspace.ErrNotFound) {
				t.Fatalf("storm %d: DeleteSeriesDefault should fail with ErrNotFound after delete, got %v", i, delSerErr)
			}
		} else {
			if !errors.Is(delTplErr, meetingworkspace.ErrVersionConflict) {
				t.Fatalf("storm %d: unexpected DeleteTemplateAgent error %v (want ErrVersionConflict)", i, delTplErr)
			}
			if prefErr != nil && delSerErr != nil {
				t.Fatalf("storm %d: DeleteTemplateAgent hit ErrVersionConflict even though both concurrent writers failed (prefErr=%v delSerErr=%v)", i, prefErr, delSerErr)
			}
			if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID); err != nil {
				t.Fatalf("storm %d: template deleted despite ErrVersionConflict: %v", i, err)
			}
			// Reset preferences default back to auto before next round.
			autoID := "auto"
			if _, err := f.mw.UpdatePreferences(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.UpdatePreferencesInput{
				DefaultTemplateID: &autoID,
			}); err != nil {
				t.Fatalf("storm %d reset default_template_id: %v", i, err)
			}
		}
	}

	// Part C: Deterministic lock-serialization proof.
	// Hold PreferencesLockKey in a separate PG tx, launch v0 PutSeriesDefault (blocks on PreferencesLockKey),
	// verify it stays blocked while lock is held, then release and confirm v0 PutSeriesDefault acquires the lock and succeeds cleanly.
	tplLock := createTpl("race_det_lock")
	holdTx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = holdTx.Rollback(ctx) }()
	if err := store.New(holdTx).AcquireAdvisoryTransactionLock(ctx, meetingworkspace.PreferencesLockKey(f.actor1.tenantID, f.actor1.humanActorID)); err != nil {
		t.Fatalf("acquire PreferencesLockKey: %v", err)
	}
	putDone := make(chan error, 1)
	go func() {
		_, err := f.mw.PutSeriesDefault(ctx, f.actor1.tenantID, f.actor1.humanActorID, "cal_det_lock", tplLock.ID, "concise")
		putDone <- err
	}()
	select {
	case err := <-putDone:
		t.Fatalf("v0 PutSeriesDefault completed while PreferencesLockKey was held (err=%v); missing advisory lock serialization", err)
	case <-time.After(120 * time.Millisecond):
		// Expected: v0 PutSeriesDefault is blocked waiting on PreferencesLockKey.
	}
	if err := holdTx.Rollback(ctx); err != nil {
		t.Fatalf("release PreferencesLockKey: %v", err)
	}
	select {
	case err := <-putDone:
		if err != nil {
			t.Fatalf("v0 PutSeriesDefault failed after lock release: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("v0 PutSeriesDefault did not finish after PreferencesLockKey release")
	}
}

func TestAgentMeetingTemplatesPostgresAbsentPreferencesRowReproAndRace(t *testing.T) {
	t.Parallel()

	f := newTemplatesPGFixture(t, "abspref")
	ctx := t.Context()

	countPrefsRows := func() int64 {
		t.Helper()
		var n int64
		if err := f.pool.QueryRow(ctx,
			`SELECT COUNT(*) FROM public.meeting_workspace_preferences WHERE tenant_id = $1 AND owner_actor_id = $2`,
			f.actor1.tenantID, f.actor1.humanActorID,
		).Scan(&n); err != nil {
			t.Fatalf("count meeting_workspace_preferences: %v", err)
		}
		return n
	}

	// Part A (Sequential repro with 0 rows initially in meeting_workspace_preferences):
	// Owner has never saved preferences -> create Tier C delete card (default_in_preferences=false) ->
	// v0 UpdatePreferences inserts the first preferences row pointing default_template_id to the template ->
	// Sponsor approval MUST fail closed with state_conflict, preserving both the template and default_template_id.
	if got := countPrefsRows(); got != 0 {
		t.Fatalf("expected 0 initial preferences rows for fresh owner, got %d", got)
	}
	wCreate := doAgentMeetingRequest(f.handler, http.MethodPost, "/api/agent/v1/meetings/templates", "th_agent_tpl_pg_a1",
		`{"slug":"absent_pref_seq","name_en":"Absent Pref Seq"}`, nil)
	if wCreate.Code != http.StatusCreated {
		t.Fatalf("create absent_pref_seq = %d %s", wCreate.Code, wCreate.Body.String())
	}
	var tplSeq teamhubagentapi.AgentMeetingSummaryTemplate
	if err := json.Unmarshal(wCreate.Body.Bytes(), &tplSeq); err != nil {
		t.Fatal(err)
	}
	if got := countPrefsRows(); got != 0 {
		t.Fatalf("expected 0 preferences rows after create, got %d", got)
	}

	wDelCard := doAgentMeetingRequest(f.handler, http.MethodDelete, "/api/agent/v1/meetings/templates/"+tplSeq.Id, "th_agent_tpl_pg_a1",
		`{"expected_state_version":"`+tplSeq.StateVersion+`","rationale":"Delete before owner saves preferences","operation_id":"op_absent_pref_seq"}`, nil)
	if wDelCard.Code != http.StatusOK {
		t.Fatalf("delete card = %d %s", wDelCard.Code, wDelCard.Body.String())
	}
	pendingSeq := decodePendingConfirmation(t, wDelCard.Body.Bytes())
	if got := countPrefsRows(); got != 0 {
		t.Fatalf("expected 0 preferences rows after opening delete card, got %d", got)
	}

	tplSeqID := tplSeq.Id
	if _, err := f.mw.UpdatePreferences(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.UpdatePreferencesInput{
		DefaultTemplateID: &tplSeqID,
	}); err != nil {
		t.Fatalf("v0 UpdatePreferences first insert: %v", err)
	}
	if got := countPrefsRows(); got != 1 {
		t.Fatalf("expected 1 preferences row after first v0 UpdatePreferences, got %d", got)
	}

	if _, err := f.typedCards.DecideDecision(ctx, f.actor1.accountID, pendingSeq.ApprovalRequestID, typedcard.DecisionAnswerCommand{
		ExpectedVersion: 1,
		Decision:        "approve",
	}); err != nil {
		t.Fatalf("DecideDecision(approve absent pref drift): %v", err)
	}
	if _, err := f.typedCards.RunDecision(ctx, pendingSeq.ApprovalRequestID); err != nil {
		t.Fatalf("RunDecision(approve absent pref drift): %v", err)
	}
	statusSeq, resSeq := f.readDecisionStatusAndResult(t, pendingSeq.ApprovalRequestID)
	if statusSeq != "failed" || !strings.Contains(resSeq, "state_conflict") {
		t.Fatalf("expected failed state_conflict on absent-pref drift, got status=%q result=%s", statusSeq, resSeq)
	}
	if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplSeq.Id); err != nil {
		t.Fatalf("template was unexpectedly deleted after absent-pref drift conflict: %v", err)
	}
	prefsAfterSeq, err := f.mw.GetPreferencesAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID)
	if err != nil || prefsAfterSeq.DefaultTemplateID != tplSeq.Id {
		t.Fatalf("default_template_id must remain %q after conflict, got prefs=%+v err=%v", tplSeq.Id, prefsAfterSeq, err)
	}

	// Part B (Concurrent repro with 0 rows initially in meeting_workspace_preferences):
	// 12 rounds racing first-ever v0 UpdatePreferences(default_template_id = tpl.ID) against DeleteTemplateAgent.
	// Every round MUST linearize cleanly with zero silent resets and zero spurious preferences rows.
	var prefFirstCount, delFirstCount int
	for i := range 12 {
		if _, err := f.pool.Exec(ctx,
			`DELETE FROM public.meeting_workspace_preferences WHERE tenant_id = $1 AND owner_actor_id = $2`,
			f.actor1.tenantID, f.actor1.humanActorID,
		); err != nil {
			t.Fatalf("round %d clear preferences: %v", i, err)
		}
		if got := countPrefsRows(); got != 0 {
			t.Fatalf("round %d expected 0 preferences rows before race, got %d", i, got)
		}

		tpl, err := f.mw.CreateTemplate(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.CreateTemplateInput{
			Slug:   fmt.Sprintf("absent_pref_race_%d", i),
			NameEn: fmt.Sprintf("Absent Pref Race %d", i),
		})
		if err != nil {
			t.Fatalf("round %d CreateTemplate: %v", i, err)
		}
		insp, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID)
		if err != nil || insp.IsDefaultInPreferences {
			t.Fatalf("round %d InspectTemplateAgent: insp=%+v err=%v", i, insp, err)
		}

		start := make(chan struct{})
		var (
			prefErr error
			delRes  meetingworkspace.TemplateDeleteResult
			delErr  error
			wg      sync.WaitGroup
		)
		tplIDCopy := tpl.ID
		wg.Add(2)
		go func() {
			defer wg.Done()
			<-start
			_, prefErr = f.mw.UpdatePreferences(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.UpdatePreferencesInput{
				DefaultTemplateID: &tplIDCopy,
			})
		}()
		go func() {
			defer wg.Done()
			<-start
			delRes, delErr = f.mw.DeleteTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID, insp.StateVersion, insp.CascadeDigest)
		}()
		close(start)
		wg.Wait()

		switch {
		case prefErr == nil && errors.Is(delErr, meetingworkspace.ErrVersionConflict):
			prefFirstCount++
			if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID); err != nil {
				t.Fatalf("round %d: template deleted despite ErrVersionConflict: %v", i, err)
			}
			if got := countPrefsRows(); got != 1 {
				t.Fatalf("round %d: expected 1 preferences row when UpdatePreferences won, got %d", i, got)
			}
			prefsAfter, err := f.mw.GetPreferencesAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID)
			if err != nil || prefsAfter.DefaultTemplateID != tpl.ID {
				t.Fatalf("round %d: default_template_id lost after conflict: prefs=%+v err=%v", i, prefsAfter, err)
			}
		case delErr == nil && errors.Is(prefErr, meetingworkspace.ErrInvalidInput):
			delFirstCount++
			if delRes.DefaultReset || delRes.SeriesDefaultsRemoved != 0 || delRes.SummaryConfigsReset != 0 {
				t.Fatalf("round %d: unexpected cascade counts when delete won first: %+v", i, delRes)
			}
			if _, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tpl.ID); !errors.Is(err, meetingworkspace.ErrNotFound) {
				t.Fatalf("round %d: deleted template still exists: err=%v", i, err)
			}
			if got := countPrefsRows(); got != 0 {
				t.Fatalf("round %d: delete must not create a spurious preferences row and failed UpdatePreferences must not persist one, got %d rows", i, got)
			}
		default:
			t.Fatalf("round %d: non-linearizable absent-pref race outcome prefErr=%v delErr=%v delRes=%+v", i, prefErr, delErr, delRes)
		}
	}
	t.Logf("absent-pref race linearizations across 12 rounds: prefFirst=%d delFirst=%d", prefFirstCount, delFirstCount)

	// Part C: Deleting a non-default template when a preferences row ALREADY exists
	// must NOT execute an unnecessary UPDATE or mutate preferences updated_at / state_version.
	autoID := "auto"
	seededPrefs, err := f.mw.UpdatePreferences(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.UpdatePreferencesInput{
		DefaultTemplateID: &autoID,
	})
	if err != nil {
		t.Fatalf("seed existing auto preferences: %v", err)
	}
	beforePrefVer := meetingworkspace.PreferencesStateVersion(seededPrefs)
	tplOther, err := f.mw.CreateTemplate(ctx, f.actor1.tenantID, f.actor1.humanActorID, meetingworkspace.CreateTemplateInput{
		Slug:   "absent_pref_unrelated",
		NameEn: "Unrelated Template",
	})
	if err != nil {
		t.Fatalf("create unrelated template: %v", err)
	}
	inspOther, err := f.mw.InspectTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplOther.ID)
	if err != nil || inspOther.IsDefaultInPreferences {
		t.Fatalf("inspect unrelated template: insp=%+v err=%v", inspOther, err)
	}
	delOther, err := f.mw.DeleteTemplateAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID, tplOther.ID, inspOther.StateVersion, inspOther.CascadeDigest)
	if err != nil || delOther.DefaultReset {
		t.Fatalf("delete unrelated template: res=%+v err=%v", delOther, err)
	}
	afterPrefs, err := f.mw.GetPreferencesAgent(ctx, f.actor1.tenantID, f.actor1.humanActorID)
	if err != nil {
		t.Fatalf("read preferences after unrelated delete: %v", err)
	}
	if afterVer := meetingworkspace.PreferencesStateVersion(afterPrefs); afterVer != beforePrefVer {
		t.Fatalf("non-default delete unexpectedly mutated preferences state_version: before=%s after=%s", beforePrefVer, afterVer)
	}
}
