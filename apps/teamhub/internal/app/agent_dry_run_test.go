package app

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pinnedwidget"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func decodeDryRunPlan(t *testing.T, rec *httptest.ResponseRecorder) teamhubagentapi.AgentDryRunPlan {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("dry-run status=%d want 200 body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q want no-store", got)
	}
	var plan teamhubagentapi.AgentDryRunPlan
	if err := json.Unmarshal(rec.Body.Bytes(), &plan); err != nil {
		t.Fatalf("unmarshal dry-run plan: %v body=%s", err, rec.Body.String())
	}
	if !plan.DryRun {
		t.Fatalf("expected dry_run=true, got %+v", plan)
	}
	if plan.RiskFlags == nil {
		t.Fatalf("risk_flags must be a non-null JSON slice, body=%s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `"risk_flags":null`) {
		t.Fatalf("risk_flags serialized as null: %s", rec.Body.String())
	}
	return plan
}

func assertVersionConflict409(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if rec.Code != http.StatusConflict {
		t.Fatalf("status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	var env teamhubagentapi.AgentApiErrorEnvelope
	if err := json.Unmarshal(rec.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode error envelope: %v body=%s", err, rec.Body.String())
	}
	if env.Error.Code != teamhubagentapi.AgentApiErrorCodeVersionConflict {
		t.Fatalf("error.code=%q want %q", env.Error.Code, teamhubagentapi.AgentApiErrorCodeVersionConflict)
	}
	if !strings.Contains(env.Error.Message, "--dry-run") {
		t.Fatalf("expected --dry-run refresh guidance in message, got %q", env.Error.Message)
	}
}

func sampleWikiAnnotation(id, tenantID string) document.WikiPageAnnotation {
	now := time.Date(2026, 12, 14, 12, 0, 0, 0, time.UTC)
	return document.WikiPageAnnotation{
		ID:               id,
		TenantID:         tenantID,
		OwnerActorID:     "actor_sponsor_1",
		PageKey:          "projects/lingerx",
		Kind:             document.WikiAnnotationPinnedFact,
		TargetSection:    "Architecture",
		Content:          "Use Thin Agent API Facade.",
		CreatedByActorID: "actor_sponsor_1",
		CreatedAt:        now,
		UpdatedAt:        now,
	}
}

func samplePinnedWidget(id, tenantID string) pinnedwidget.Widget {
	now := time.Date(2026, 12, 14, 14, 30, 0, 0, time.UTC)
	return pinnedwidget.Widget{
		ID:              id,
		TenantID:        tenantID,
		OwnerActorID:    "actor_sponsor_1",
		SourceRoomID:    "room_ctx",
		SourceMessageID: "msg_1",
		Title:           "Sprint Burndown",
		HTMLFragment:    "<div>80% complete</div>",
		SizePreset:      pinnedwidget.SizePresetCompact,
		DesktopPinned:   true,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
}

func TestAgentDryRunTierBAndTierCPlansAndZeroMutations(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_ctx": sampleRoom("room_ctx", "tenant_1", "Platform Ops"),
		},
	}
	roomApp, roomCards := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)

	// 1. Tier B: room_update (change -> affected_count=1, no-op -> affected_count=0 + empty risk_flags[]).
	roomUpdPlan := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id":     "room_ctx",
		"name":        "Platform Ops v2",
		"description": "Updated charter",
		"dry_run":     true,
	}))
	if roomUpdPlan.Action != "room_update" || roomUpdPlan.Tier != teamhubagentapi.AgentDryRunTierB ||
		roomUpdPlan.RequiresConfirmation || roomUpdPlan.AffectedCount != 1 {
		t.Fatalf("unexpected room_update plan: %+v", roomUpdPlan)
	}
	if roomUpdPlan.ExpectedStateVersion != collaboration.RoomUpdateStateVersion(roomSvc.rooms["room_ctx"]) {
		t.Fatalf("room_update version=%q want %q", roomUpdPlan.ExpectedStateVersion, collaboration.RoomUpdateStateVersion(roomSvc.rooms["room_ctx"]))
	}
	if !slices.Contains(roomUpdPlan.RiskFlags, teamhubagentapi.AgentDryRunRiskFlagMetadataChange) {
		t.Fatalf("expected metadata_change risk flag, got %+v", roomUpdPlan.RiskFlags)
	}
	if roomUpdPlan.FrozenDiff.ResourceType != "room" || roomUpdPlan.FrozenDiff.TargetId != "room_ctx" || len(roomUpdPlan.FrozenDiff.Changes) != 2 {
		t.Fatalf("unexpected room_update frozen_diff: %+v", roomUpdPlan.FrozenDiff)
	}

	roomUpdNoop := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id": "room_ctx",
		"name":    "Platform Ops",
		"dry_run": true,
	}))
	if roomUpdNoop.AffectedCount != 0 || len(roomUpdNoop.RiskFlags) != 0 {
		t.Fatalf("expected idempotent no-op room_update plan with affected_count=0 and risk_flags=[], got %+v", roomUpdNoop)
	}

	// 2. Tier B: room_archive_update (archive active -> affected_count=1, unarchive active -> affected_count=0).
	roomArchPlan := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_ctx",
		"archived": true,
		"dry_run":  true,
	}))
	if roomArchPlan.Action != "room_archive_update" || roomArchPlan.Tier != teamhubagentapi.AgentDryRunTierB ||
		roomArchPlan.RequiresConfirmation || roomArchPlan.AffectedCount != 1 {
		t.Fatalf("unexpected room_archive plan: %+v", roomArchPlan)
	}
	if roomArchPlan.ExpectedStateVersion != collaboration.RoomArchiveStateVersion(roomSvc.rooms["room_ctx"]) {
		t.Fatalf("room_archive version=%q want %q", roomArchPlan.ExpectedStateVersion, collaboration.RoomArchiveStateVersion(roomSvc.rooms["room_ctx"]))
	}
	if !slices.Contains(roomArchPlan.RiskFlags, teamhubagentapi.AgentDryRunRiskFlagArchiveStateChange) {
		t.Fatalf("expected archive_state_change risk flag, got %+v", roomArchPlan.RiskFlags)
	}
	if derefString(roomArchPlan.FrozenDiff.StateBefore) != "active" || derefString(roomArchPlan.FrozenDiff.StateAfter) != "archived" {
		t.Fatalf("unexpected room_archive transition: %+v", roomArchPlan.FrozenDiff)
	}

	roomUnarchNoop := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_ctx",
		"archived": false,
		"dry_run":  true,
	}))
	if roomUnarchNoop.AffectedCount != 0 || len(roomUnarchNoop.RiskFlags) != 0 {
		t.Fatalf("expected no-op unarchive on active room, got %+v", roomUnarchNoop)
	}

	// 3. Tier C: room_delete (requires_confirmation=true, ZERO confirmation cards created).
	roomDelPlan := decodeDryRunPlan(t, invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id":   "room_ctx",
		"rationale": "Finished sprint",
		"dry_run":   true,
	}))
	if roomDelPlan.Action != "room_delete" || roomDelPlan.Tier != teamhubagentapi.AgentDryRunTierC ||
		!roomDelPlan.RequiresConfirmation || roomDelPlan.AffectedCount != 1 {
		t.Fatalf("unexpected room_delete plan: %+v", roomDelPlan)
	}
	if roomDelPlan.ExpectedStateVersion != roomDeleteStateVersion(roomSvc.rooms["room_ctx"]) {
		t.Fatalf("room_delete version=%q want %q", roomDelPlan.ExpectedStateVersion, roomDeleteStateVersion(roomSvc.rooms["room_ctx"]))
	}
	for _, wantFlag := range []teamhubagentapi.AgentDryRunRiskFlag{
		teamhubagentapi.AgentDryRunRiskFlagDestructive,
		teamhubagentapi.AgentDryRunRiskFlagIrreversible,
		teamhubagentapi.AgentDryRunRiskFlagConfirmationRequired,
	} {
		if !slices.Contains(roomDelPlan.RiskFlags, wantFlag) {
			t.Fatalf("room_delete missing risk flag %q: %+v", wantFlag, roomDelPlan.RiskFlags)
		}
	}
	if roomSvc.updateCalls != 0 || roomSvc.archiveCall != 0 || roomSvc.deleteCalls != 0 || len(*roomCards) != 0 {
		t.Fatalf("room dry-runs mutated state or opened cards: upd=%d arch=%d del=%d cards=%d",
			roomSvc.updateCalls, roomSvc.archiveCall, roomSvc.deleteCalls, len(*roomCards))
	}

	// 4 & 5. Wiki annotations update (Tier B) and delete (Tier C).
	wikiSvc := &fakeAgentWikiPersonalService{
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_1": sampleWikiAnnotation("wanno_1", "tenant_1"),
		},
	}
	wikiApp, wikiCards := newWikiPersonalTestApp(auth, wikiSvc, nil)

	wikiUpdPlan := decodeDryRunPlan(t, invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id": "wanno_1",
		"kind":          "correction",
		"content":       "Updated invariant",
		"dry_run":       true,
	}))
	if wikiUpdPlan.Action != "wiki_annotations_update" || wikiUpdPlan.Tier != teamhubagentapi.AgentDryRunTierB ||
		wikiUpdPlan.RequiresConfirmation || wikiUpdPlan.AffectedCount != 1 {
		t.Fatalf("unexpected wiki_annotations_update plan: %+v", wikiUpdPlan)
	}
	if wikiUpdPlan.ExpectedStateVersion != wikiAnnotationStateVersion(wikiSvc.annotations["wanno_1"]) {
		t.Fatalf("wiki_annotations_update version mismatch: got %q", wikiUpdPlan.ExpectedStateVersion)
	}

	wikiUpdNoop := decodeDryRunPlan(t, invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id": "wanno_1",
		"content":       "Use Thin Agent API Facade.",
		"dry_run":       true,
	}))
	if wikiUpdNoop.AffectedCount != 0 || len(wikiUpdNoop.RiskFlags) != 0 {
		t.Fatalf("expected no-op wiki update plan, got %+v", wikiUpdNoop)
	}

	wikiDelPlan := decodeDryRunPlan(t, invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id": "wanno_1",
		"dry_run":       true,
	}))
	if wikiDelPlan.Action != "wiki_annotations_delete" || wikiDelPlan.Tier != teamhubagentapi.AgentDryRunTierC ||
		!wikiDelPlan.RequiresConfirmation || wikiDelPlan.AffectedCount != 1 {
		t.Fatalf("unexpected wiki_annotations_delete plan: %+v", wikiDelPlan)
	}
	if wikiSvc.updateCalls != 0 || wikiSvc.deleteCalls != 0 || len(*wikiCards) != 0 {
		t.Fatalf("wiki dry-runs mutated state or opened cards: upd=%d del=%d cards=%d",
			wikiSvc.updateCalls, wikiSvc.deleteCalls, len(*wikiCards))
	}

	// 6. Tier C: widgets_delete (requires_confirmation=true, ZERO confirmation cards created).
	widgetsSvc := &fakeAgentPinnedWidgetsService{
		widgets: map[string]pinnedwidget.Widget{
			"pwid_1": samplePinnedWidget("pwid_1", "tenant_1"),
		},
	}
	widgetApp, widgetCards := newStudioAlchemyWidgetsTestApp(auth, nil, nil, widgetsSvc)

	widgetDelPlan := decodeDryRunPlan(t, invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id": "pwid_1",
		"dry_run":   true,
	}))
	if widgetDelPlan.Action != "widgets_delete" || widgetDelPlan.Tier != teamhubagentapi.AgentDryRunTierC ||
		!widgetDelPlan.RequiresConfirmation || widgetDelPlan.AffectedCount != 1 {
		t.Fatalf("unexpected widgets_delete plan: %+v", widgetDelPlan)
	}
	if widgetDelPlan.ExpectedStateVersion != widgetStateVersion(widgetsSvc.widgets["pwid_1"]) {
		t.Fatalf("widgets_delete version mismatch: got %q", widgetDelPlan.ExpectedStateVersion)
	}
	if derefString(widgetDelPlan.FrozenDiff.StateBefore) != "desktop_pinned" || derefString(widgetDelPlan.FrozenDiff.StateAfter) != "deleted" {
		t.Fatalf("unexpected widgets_delete transition: %+v", widgetDelPlan.FrozenDiff)
	}
	if widgetsSvc.deleteCalls != 0 || len(*widgetCards) != 0 {
		t.Fatalf("widget dry-run mutated state or opened cards: del=%d cards=%d", widgetsSvc.deleteCalls, len(*widgetCards))
	}
}

func TestAgentDryRunSanitizesSecretsHostPathsAndBidiControls(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	noisyAnnotation := sampleWikiAnnotation("wanno_secret", "tenant_1")
	noisyAnnotation.Content = "Token sk-proj-1234567890abcdefghijklmnop in /Users/alice/.env \u202eoverride\nnext"
	wikiSvc := &fakeAgentWikiPersonalService{
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_secret": noisyAnnotation,
		},
	}
	wikiApp, _ := newWikiPersonalTestApp(auth, wikiSvc, nil)

	rec := invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id": "wanno_secret",
		"dry_run":       true,
	})
	_ = decodeDryRunPlan(t, rec)
	body := rec.Body.String()
	for _, forbidden := range []string{"sk-proj-1234567890abcdefghijklmnop", "/Users/alice", "\u202e"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("dry-run plan leaked unsanitized token %q in body: %s", forbidden, body)
		}
	}
}

func TestAgentDryRunFailsClosedUnderSecurityGatesAndCrossTenant(t *testing.T) {
	t.Parallel()

	// Verify read_only_sweep HTTP middleware also denies all 6 routes.
	for _, routePath := range []string{
		"/api/agent/v1/rooms/update",
		"/api/agent/v1/rooms/archive",
		"/api/agent/v1/rooms/delete",
		"/api/agent/v1/wiki/annotations/update",
		"/api/agent/v1/wiki/annotations/delete",
		"/api/agent/v1/widgets/delete",
	} {
		if readOnlySweepAllowedRoute(http.MethodPost, routePath, routePath) {
			t.Fatalf("route %s must never be permitted by read_only_sweep middleware", routePath)
		}
	}

	deniedAuthCases := []struct {
		name string
		auth agentauth.Authorization
	}{
		{"read_only_sweep", newParityPolicyAuth("anotherme", agentcredential.PolicyModeReadOnlySweep, "", false)},
		{"external_non_owner", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", true)},
		{"task_context", newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "task_42", false)},
		{"general_agent", newParityPolicyAuth("general", agentcredential.PolicyModeDefault, "", false)},
	}

	for _, tc := range deniedAuthCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			roomSvc := &fakeAgentRoomLifecycleService{
				rooms: map[string]httpapi.Room{"room_ctx": sampleRoom("room_ctx", "tenant_1", "Ops")},
			}
			roomApp, roomCards := newInboxRoomPinsTestApp(tc.auth, nil, roomSvc, nil)
			wikiSvc := &fakeAgentWikiPersonalService{
				annotations: map[string]document.WikiPageAnnotation{"wanno_1": sampleWikiAnnotation("wanno_1", "tenant_1")},
			}
			wikiApp, wikiCards := newWikiPersonalTestApp(tc.auth, wikiSvc, nil)
			widgetsSvc := &fakeAgentPinnedWidgetsService{
				widgets: map[string]pinnedwidget.Widget{"pwid_1": samplePinnedWidget("pwid_1", "tenant_1")},
			}
			widgetApp, widgetCards := newStudioAlchemyWidgetsTestApp(tc.auth, nil, nil, widgetsSvc)

			invocations := map[string]*httptest.ResponseRecorder{
				"room_update":             invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{"room_id": "room_ctx", "name": "New", "dry_run": true}),
				"room_archive_update":     invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_ctx", "archived": true, "dry_run": true}),
				"room_delete":             invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{"room_id": "room_ctx", "dry_run": true}),
				"wiki_annotations_update": invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{"annotation_id": "wanno_1", "content": "New", "dry_run": true}),
				"wiki_annotations_delete": invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{"annotation_id": "wanno_1", "dry_run": true}),
				"widgets_delete":          invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{"widget_id": "pwid_1", "dry_run": true}),
			}
			for action, rec := range invocations {
				if rec.Code != http.StatusForbidden {
					t.Fatalf("%s/%s dry-run status=%d want 403 body=%s", tc.name, action, rec.Code, rec.Body.String())
				}
			}
			if roomSvc.updateCalls != 0 || roomSvc.archiveCall != 0 || roomSvc.deleteCalls != 0 ||
				wikiSvc.updateCalls != 0 || wikiSvc.deleteCalls != 0 || widgetsSvc.deleteCalls != 0 ||
				len(*roomCards) != 0 || len(*wikiCards) != 0 || len(*widgetCards) != 0 {
				t.Fatalf("%s denied dry-runs triggered mutations or cards", tc.name)
			}
		})
	}

	// Cross-tenant dry-run must fail closed with 404 and leak zero target metadata.
	ownerAuth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_t2": sampleRoom("room_t2", "tenant_2", "Secret Tenant 2 Room"),
			"room_direct": func() httpapi.Room {
				r := sampleRoom("room_direct", "tenant_1", "DM")
				r.Kind = httpapi.RoomKindDirect
				return r
			}(),
		},
	}
	roomApp, _ := newInboxRoomPinsTestApp(ownerAuth, nil, roomSvc, nil)
	wikiSvc := &fakeAgentWikiPersonalService{
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_t2": sampleWikiAnnotation("wanno_t2", "tenant_2"),
		},
	}
	wikiApp, _ := newWikiPersonalTestApp(ownerAuth, wikiSvc, nil)
	widgetsSvc := &fakeAgentPinnedWidgetsService{
		widgets: map[string]pinnedwidget.Widget{
			"pwid_t2": samplePinnedWidget("pwid_t2", "tenant_2"),
		},
	}
	widgetApp, _ := newStudioAlchemyWidgetsTestApp(ownerAuth, nil, nil, widgetsSvc)

	crossTenantChecks := map[string]*httptest.ResponseRecorder{
		"room_update":             invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{"room_id": "room_t2", "name": "Hijack", "dry_run": true}),
		"room_archive_update":     invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_t2", "archived": true, "dry_run": true}),
		"room_delete":             invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{"room_id": "room_t2", "dry_run": true}),
		"wiki_annotations_update": invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{"annotation_id": "wanno_t2", "content": "Hijack", "dry_run": true}),
		"wiki_annotations_delete": invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{"annotation_id": "wanno_t2", "dry_run": true}),
		"widgets_delete":          invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{"widget_id": "pwid_t2", "dry_run": true}),
	}
	for action, rec := range crossTenantChecks {
		if rec.Code != http.StatusNotFound {
			t.Fatalf("cross-tenant %s dry-run status=%d want 404 body=%s", action, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "Secret Tenant 2") {
			t.Fatalf("cross-tenant %s dry-run leaked target metadata: %s", action, rec.Body.String())
		}
	}

	// Immutable Direct Room dry-run fails closed with 409.
	if rec := invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{"room_id": "room_direct", "name": "Nope", "dry_run": true}); rec.Code != http.StatusConflict {
		t.Fatalf("direct room update dry-run status=%d want 409", rec.Code)
	}
	if rec := invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{"room_id": "room_direct", "archived": true, "dry_run": true}); rec.Code != http.StatusConflict {
		t.Fatalf("direct room archive dry-run status=%d want 409", rec.Code)
	}
	roomSvc.preflightFn = func(context.Context, string, string, string) (httpapi.Room, error) {
		return httpapi.Room{}, collaboration.ErrRoomOwnerRequired
	}
	if rec := invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{"room_id": "room_ctx", "dry_run": true}); rec.Code != http.StatusForbidden {
		t.Fatalf("non-owner room delete dry-run status=%d want 403", rec.Code)
	}

	// Missing bearer token fails closed with 401 on dry_run: true.
	unauthRec := httptest.NewRecorder()
	unauthCtx, _ := gin.CreateTestContext(unauthRec)
	unauthCtx.Request = httptest.NewRequest(http.MethodPost, "/api/agent/v1/rooms/delete", strings.NewReader(`{"room_id":"room_ctx","dry_run":true}`))
	unauthCtx.Request.Header.Set("Content-Type", "application/json")
	roomApp.deleteAgentRoom(unauthCtx)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated dry-run status=%d want 401 body=%s", unauthRec.Code, unauthRec.Body.String())
	}
}

func TestAgentExpectedStateVersionApplyAndTOCTOUConflict(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)

	// --- Room Lifecycle (Tier B update + archive, Tier C delete) ---
	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_1": sampleRoom("room_1", "tenant_1", "Ops"),
		},
	}
	roomApp, roomCards := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)

	// Plan -> get version v1.
	v1 := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id": "room_1",
		"name":    "Ops v2",
		"dry_run": true,
	})).ExpectedStateVersion

	// Malformed expected_state_version -> 400 invalid_request, zero writes.
	for _, badVer := range []string{"", "   ", "--json", "bad version", "roomv1:bad\x00x", strings.Repeat("a", 257)} {
		rec := invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
			"room_id":                "room_1",
			"name":                   "Ops v2",
			"expected_state_version": badVer,
		})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("malformed expected_state_version %q status=%d want 400 body=%s", badVer, rec.Code, rec.Body.String())
		}
	}
	if roomSvc.updateCalls != 0 {
		t.Fatalf("malformed expected_state_version mutated room: calls=%d", roomSvc.updateCalls)
	}

	// Matching v1 succeeds for Tier B room_update.
	updOk := invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id":                "room_1",
		"name":                   "Ops v2",
		"expected_state_version": v1,
	})
	if updOk.Code != http.StatusOK || roomSvc.updateCalls != 1 {
		t.Fatalf("room_update with matching expected_state_version failed: status=%d calls=%d body=%s", updOk.Code, roomSvc.updateCalls, updOk.Body.String())
	}

	// Stale v1 now fails closed with 409 version_conflict on room_update, room_archive, room_delete, AND dry_run verify.
	assertVersionConflict409(t, invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id":                "room_1",
		"name":                   "Ops v3",
		"expected_state_version": v1,
	}))
	assertVersionConflict409(t, invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":                "room_1",
		"archived":               true,
		"expected_state_version": v1,
	}))
	assertVersionConflict409(t, invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id":                "room_1",
		"expected_state_version": v1,
	}))
	assertVersionConflict409(t, invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id":                "room_1",
		"dry_run":                true,
		"expected_state_version": v1,
	}))
	if roomSvc.updateCalls != 1 || roomSvc.archiveCall != 0 || roomSvc.deleteCalls != 0 || len(*roomCards) != 0 {
		t.Fatalf("stale v1 caused writes or confirmation cards: upd=%d arch=%d del=%d cards=%d",
			roomSvc.updateCalls, roomSvc.archiveCall, roomSvc.deleteCalls, len(*roomCards))
	}

	// Refresh plan -> v2 -> archive succeeds -> refresh plan -> v3 -> Tier C delete issues card carrying v3.
	v2 := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_1",
		"archived": true,
		"dry_run":  true,
	})).ExpectedStateVersion
	archOk := invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":                "room_1",
		"archived":               true,
		"expected_state_version": v2,
	})
	if archOk.Code != http.StatusOK || roomSvc.archiveCall != 1 {
		t.Fatalf("room_archive with matching v2 failed: status=%d calls=%d body=%s", archOk.Code, roomSvc.archiveCall, archOk.Body.String())
	}

	v3 := decodeDryRunPlan(t, invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id": "room_1",
		"dry_run": true,
	})).ExpectedStateVersion
	delCardRec := invokeAgentJSON(roomApp.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id":                "room_1",
		"expected_state_version": v3,
	})
	if delCardRec.Code != http.StatusOK || len(*roomCards) != 1 {
		t.Fatalf("room_delete with matching v3 failed: status=%d cards=%d body=%s", delCardRec.Code, len(*roomCards), delCardRec.Body.String())
	}
	if got := (*roomCards)[0].CliActionConfirmation.Request.ExpectedStateVersion; got != v3 {
		t.Fatalf("confirmation card ExpectedStateVersion=%q want %q", got, v3)
	}
	roomReqBytes, _ := json.Marshal((*roomCards)[0].CliActionConfirmation.Request)
	roomExecRes, err := roomApp.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_room_apply",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            roomReqBytes,
	})
	if err != nil || roomExecRes.Status != "succeeded" || roomSvc.deleteCalls != 1 {
		t.Fatalf("room_delete approval failed: status=%q outcome=%q calls=%d err=%v", roomExecRes.Status, roomExecRes.Outcome, roomSvc.deleteCalls, err)
	}

	// --- Wiki Annotations (Tier B update, Tier C delete) ---
	wikiSvc := &fakeAgentWikiPersonalService{
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_1": sampleWikiAnnotation("wanno_1", "tenant_1"),
		},
	}
	wikiApp, wikiCards := newWikiPersonalTestApp(auth, wikiSvc, nil)

	wv1 := decodeDryRunPlan(t, invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id": "wanno_1",
		"content":       "New fact v2",
		"dry_run":       true,
	})).ExpectedStateVersion

	if okRec := invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id":          "wanno_1",
		"content":                "New fact v2",
		"expected_state_version": wv1,
	}); okRec.Code != http.StatusOK || wikiSvc.updateCalls != 1 {
		t.Fatalf("wiki_annotations_update with matching version failed: status=%d calls=%d body=%s", okRec.Code, wikiSvc.updateCalls, okRec.Body.String())
	}

	// Stale wv1 fails closed on both update and delete without opening cards.
	assertVersionConflict409(t, invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id":          "wanno_1",
		"content":                "New fact v3",
		"expected_state_version": wv1,
	}))
	assertVersionConflict409(t, invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id":          "wanno_1",
		"expected_state_version": wv1,
	}))
	if wikiSvc.updateCalls != 1 || wikiSvc.deleteCalls != 0 || len(*wikiCards) != 0 {
		t.Fatalf("stale wiki version caused writes or cards: upd=%d del=%d cards=%d", wikiSvc.updateCalls, wikiSvc.deleteCalls, len(*wikiCards))
	}

	// Fresh wv2 issues Tier C confirmation card carrying wv2.
	wv2 := decodeDryRunPlan(t, invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id": "wanno_1",
		"dry_run":       true,
	})).ExpectedStateVersion
	if delRec := invokeAgentJSON(wikiApp.deleteAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/delete", map[string]any{
		"annotation_id":          "wanno_1",
		"expected_state_version": wv2,
	}); delRec.Code != http.StatusOK || len(*wikiCards) != 1 {
		t.Fatalf("wiki_annotations_delete with fresh wv2 failed: status=%d cards=%d body=%s", delRec.Code, len(*wikiCards), delRec.Body.String())
	}
	if got := (*wikiCards)[0].CliActionConfirmation.Request.ExpectedStateVersion; got != wv2 {
		t.Fatalf("wiki delete card ExpectedStateVersion=%q want %q", got, wv2)
	}

	// --- Pinned Widgets (Tier C delete) ---
	widgetsSvc := &fakeAgentPinnedWidgetsService{
		widgets: map[string]pinnedwidget.Widget{
			"pwid_1": samplePinnedWidget("pwid_1", "tenant_1"),
		},
	}
	widgetApp, widgetCards := newStudioAlchemyWidgetsTestApp(auth, nil, nil, widgetsSvc)

	pwv1 := decodeDryRunPlan(t, invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id": "pwid_1",
		"dry_run":   true,
	})).ExpectedStateVersion

	// Concurrent edit invalidates pwv1 -> 409 version_conflict, zero cards.
	editedWidget := widgetsSvc.widgets["pwid_1"]
	editedWidget.Title = "Sprint Burndown v2"
	editedWidget.UpdatedAt = editedWidget.UpdatedAt.Add(time.Minute)
	widgetsSvc.widgets["pwid_1"] = editedWidget

	assertVersionConflict409(t, invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id":              "pwid_1",
		"expected_state_version": pwv1,
	}))
	if len(*widgetCards) != 0 || widgetsSvc.deleteCalls != 0 {
		t.Fatalf("stale widget delete created card or deleted: cards=%d del=%d", len(*widgetCards), widgetsSvc.deleteCalls)
	}

	// Fresh pwv2 -> opens Tier C confirmation card carrying pwv2 -> approval executes cleanly.
	pwv2 := decodeDryRunPlan(t, invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id": "pwid_1",
		"dry_run":   true,
	})).ExpectedStateVersion
	if delRec := invokeAgentJSON(widgetApp.deleteAgentPinnedWidget, http.MethodPost, "/api/agent/v1/widgets/delete", map[string]any{
		"widget_id":              "pwid_1",
		"expected_state_version": pwv2,
	}); delRec.Code != http.StatusOK || len(*widgetCards) != 1 {
		t.Fatalf("widgets_delete with fresh pwv2 failed: status=%d cards=%d body=%s", delRec.Code, len(*widgetCards), delRec.Body.String())
	}
	if got := (*widgetCards)[0].CliActionConfirmation.Request.ExpectedStateVersion; got != pwv2 {
		t.Fatalf("widget delete card ExpectedStateVersion=%q want %q", got, pwv2)
	}
	widgetReqBytes, _ := json.Marshal((*widgetCards)[0].CliActionConfirmation.Request)
	widgetExecRes, err := widgetApp.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_widget_apply",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            widgetReqBytes,
	})
	if err != nil || widgetExecRes.Status != "succeeded" || widgetsSvc.deleteCalls != 1 {
		t.Fatalf("widgets_delete approval failed: status=%q outcome=%q calls=%d err=%v", widgetExecRes.Status, widgetExecRes.Outcome, widgetsSvc.deleteCalls, err)
	}
}

func TestAgentRoomDryRunPreconditionsMatchRealApply(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	parentID := "room_parent"
	channel := httpapi.RoomChannel("imessage")
	activeTrue := true

	channelRoom := sampleRoom("room_channel", "tenant_1", "iMessage Channel")
	channelRoom.Channel = &channel
	channelRoom.DirectPeerActive = &activeTrue

	sideChatRoom := sampleRoom("room_sidechat", "tenant_1", "Group Side Chat")
	sideChatRoom.SideChatOfRoomId = &parentID

	threadRoom := sampleRoom("room_thread", "tenant_1", "Thread")
	threadRoom.Kind = httpapi.RoomKindThread

	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_nonowner": sampleRoom("room_nonowner", "tenant_1", "Shared Room"),
			"room_channel":  channelRoom,
			"room_sidechat": sideChatRoom,
			"room_thread":   threadRoom,
			"room_work":     sampleRoom("room_work", "tenant_1", "Work Item Room"),
		},
		nonOwnerRooms: map[string]bool{"room_nonowner": true},
		workRooms:     map[string]bool{"room_work": true},
	}
	app, _ := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)

	updateCases := []struct {
		name       string
		roomID     string
		wantStatus int
	}{
		{"non_owner", "room_nonowner", http.StatusForbidden},
		{"channel", "room_channel", http.StatusConflict},
		{"group_side_chat", "room_sidechat", http.StatusConflict},
		{"thread", "room_thread", http.StatusConflict},
	}
	for _, tc := range updateCases {
		dryRec := invokeAgentJSON(app.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
			"room_id": tc.roomID,
			"name":    "Blocked Rename",
			"dry_run": true,
		})
		applyRec := invokeAgentJSON(app.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
			"room_id": tc.roomID,
			"name":    "Blocked Rename",
		})
		if dryRec.Code != tc.wantStatus || applyRec.Code != tc.wantStatus {
			t.Fatalf("room_update %s: dry=%d apply=%d want=%d dryBody=%s applyBody=%s",
				tc.name, dryRec.Code, applyRec.Code, tc.wantStatus, dryRec.Body.String(), applyRec.Body.String())
		}
		var dryEnv, applyEnv teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(dryRec.Body.Bytes(), &dryEnv); err != nil {
			t.Fatalf("decode dry error: %v", err)
		}
		if err := json.Unmarshal(applyRec.Body.Bytes(), &applyEnv); err != nil {
			t.Fatalf("decode apply error: %v", err)
		}
		if dryEnv.Error.Code != applyEnv.Error.Code {
			t.Fatalf("room_update %s error code mismatch: dry=%q apply=%q", tc.name, dryEnv.Error.Code, applyEnv.Error.Code)
		}
	}

	archiveCases := []struct {
		name       string
		roomID     string
		wantStatus int
	}{
		{"non_owner", "room_nonowner", http.StatusForbidden},
		{"channel", "room_channel", http.StatusConflict},
		{"group_side_chat", "room_sidechat", http.StatusConflict},
		{"thread", "room_thread", http.StatusConflict},
		{"work_room", "room_work", http.StatusConflict},
	}
	for _, tc := range archiveCases {
		dryRec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
			"room_id":  tc.roomID,
			"archived": true,
			"dry_run":  true,
		})
		applyRec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
			"room_id":  tc.roomID,
			"archived": true,
		})
		if dryRec.Code != tc.wantStatus || applyRec.Code != tc.wantStatus {
			t.Fatalf("room_archive %s: dry=%d apply=%d want=%d dryBody=%s applyBody=%s",
				tc.name, dryRec.Code, applyRec.Code, tc.wantStatus, dryRec.Body.String(), applyRec.Body.String())
		}
		var dryEnv, applyEnv teamhubagentapi.AgentApiErrorEnvelope
		if err := json.Unmarshal(dryRec.Body.Bytes(), &dryEnv); err != nil {
			t.Fatalf("decode dry error: %v", err)
		}
		if err := json.Unmarshal(applyRec.Body.Bytes(), &applyEnv); err != nil {
			t.Fatalf("decode apply error: %v", err)
		}
		if dryEnv.Error.Code != applyEnv.Error.Code {
			t.Fatalf("room_archive %s error code mismatch: dry=%q apply=%q", tc.name, dryEnv.Error.Code, applyEnv.Error.Code)
		}
	}
	if roomSvc.updateCalls != 0 || roomSvc.archiveCall != 0 {
		t.Fatalf("ineligible rooms mutated: updates=%d archives=%d", roomSvc.updateCalls, roomSvc.archiveCall)
	}
}

func TestAgentRoomArchiveRevokedPeerDirectRoomDryRunAndApply(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	activeFalse := false
	archivedFalse := false
	activeTrue := true

	revokedDirect := sampleRoom("room_dm_revoked", "tenant_1", "Retired Bot DM")
	revokedDirect.Kind = httpapi.RoomKindDirect
	revokedDirect.DirectPeerActive = &activeFalse
	revokedDirect.DirectPeerArchived = &archivedFalse

	activeDirect := sampleRoom("room_dm_active", "tenant_1", "Live Bot DM")
	activeDirect.Kind = httpapi.RoomKindDirect
	activeDirect.DirectPeerActive = &activeTrue
	activeDirect.DirectPeerArchived = &archivedFalse

	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{
			"room_dm_revoked": revokedDirect,
			"room_dm_active":  activeDirect,
		},
	}
	app, _ := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)

	// Inactive revoked-peer Direct Room: BOTH dry_run and real apply succeed.
	plan := decodeDryRunPlan(t, invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_dm_revoked",
		"archived": true,
		"dry_run":  true,
	}))
	if plan.AffectedCount != 1 || !strings.HasPrefix(plan.ExpectedStateVersion, "roomarc1:") {
		t.Fatalf("unexpected revoked-peer DM dry-run plan: %+v", plan)
	}
	applyRec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":                "room_dm_revoked",
		"archived":               true,
		"expected_state_version": plan.ExpectedStateVersion,
	})
	if applyRec.Code != http.StatusOK || roomSvc.archiveCall != 1 {
		t.Fatalf("archiving revoked-peer DM failed: status=%d calls=%d body=%s", applyRec.Code, roomSvc.archiveCall, applyRec.Body.String())
	}
	var detail teamhubagentapi.AgentRoomDetail
	if err := json.Unmarshal(applyRec.Body.Bytes(), &detail); err != nil || !detail.Archived || detail.Kind != teamhubagentapi.AgentRoomKindDirect {
		t.Fatalf("unexpected archived revoked-peer DM detail: %+v err=%v", detail, err)
	}

	// Active-peer Direct Room still fails closed with 409 on both dry_run and apply.
	if rec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_dm_active",
		"archived": true,
		"dry_run":  true,
	}); rec.Code != http.StatusConflict {
		t.Fatalf("active DM dry-run status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(app.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_dm_active",
		"archived": true,
	}); rec.Code != http.StatusConflict {
		t.Fatalf("active DM apply status=%d want 409 body=%s", rec.Code, rec.Body.String())
	}
}

func TestRoomDeleteStateVersionPreWave3GoldenCompatibility(t *testing.T) {
	t.Parallel()

	// Exact pre-Wave-3 formula: sha256(id|tenant_id|name|updated_at|archived_at)[:16]
	// with pipe delimiter and WITHOUT description, so in-flight Tier C room.delete
	// confirmation cards minted before Wave 3 stay 100% compatible across deploys.
	room := sampleRoom("room_golden", "tenant_1", "Legacy Room")
	legacyPayload := strings.Join([]string{
		"room_golden",
		"tenant_1",
		"Legacy Room",
		"2026-12-14T09:00:00Z",
		"",
	}, "|")
	legacySum := sha256.Sum256([]byte(legacyPayload))
	wantLegacyToken := "roomv1:" + hex.EncodeToString(legacySum[:16])
	const pinnedGoldenToken = "roomv1:889b961059c8d36b85a05d7f2f861b6f"
	if wantLegacyToken != pinnedGoldenToken {
		t.Fatalf("golden digest sanity mismatch: computed=%q pinned=%q", wantLegacyToken, pinnedGoldenToken)
	}

	gotDeleteToken := roomDeleteStateVersion(room)
	if gotDeleteToken != pinnedGoldenToken {
		t.Fatalf("roomDeleteStateVersion=%q want exact pre-Wave-3 token %q", gotDeleteToken, pinnedGoldenToken)
	}

	// Changing description alone changes roomupd1: while preserving pre-Wave-3 roomv1:
	// and roomarc1: prefixes remain cleanly separated.
	updBefore := collaboration.RoomUpdateStateVersion(room)
	arcBefore := collaboration.RoomArchiveStateVersion(room)
	if !strings.HasPrefix(updBefore, "roomupd1:") || !strings.HasPrefix(arcBefore, "roomarc1:") {
		t.Fatalf("unexpected room prefixes: update=%q archive=%q", updBefore, arcBefore)
	}
	newDesc := "Changed description"
	roomDescChanged := room
	roomDescChanged.Description = &newDesc
	if collaboration.RoomUpdateStateVersion(roomDescChanged) == updBefore {
		t.Fatal("expected RoomUpdateStateVersion to change when Description changes")
	}
	if roomDeleteStateVersion(roomDescChanged) != pinnedGoldenToken {
		t.Fatalf("roomDeleteStateVersion changed with Description: got %q want %q", roomDeleteStateVersion(roomDescChanged), pinnedGoldenToken)
	}

	// Verify an already-pending pre-Wave-3 Tier C confirmation card passes CheckTOCTOU and executes.
	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{"room_golden": room},
	}
	app, _ := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)

	delPlan := decodeDryRunPlan(t, invokeAgentJSON(app.deleteAgentRoom, http.MethodPost, "/api/agent/v1/rooms/delete", map[string]any{
		"room_id": "room_golden",
		"dry_run": true,
	}))
	if delPlan.ExpectedStateVersion != pinnedGoldenToken {
		t.Fatalf("room delete dry_run expected_state_version=%q want %q", delPlan.ExpectedStateVersion, pinnedGoldenToken)
	}

	paramsBytes, _ := json.Marshal(roomDeleteConfirmParams{RoomID: "room_golden", TenantID: "tenant_1"})
	legacyCardReq := typedcard.CliActionConfirmationRequest{
		ActionCode:           cliActionCodeRoomDelete,
		Domain:               "room",
		SponsorActorID:       "actor_sponsor_1",
		SponsorAccountID:     "account_sponsor_1",
		ExpectedStateVersion: pinnedGoldenToken,
		Params:               paramsBytes,
	}
	digest, err := typedcard.ComputeCliActionDigest(legacyCardReq)
	if err != nil {
		t.Fatalf("ComputeCliActionDigest: %v", err)
	}
	legacyCardReq.ActionDigest = digest
	reqBytes, _ := json.Marshal(legacyCardReq)
	res, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_legacy_pre_w3",
		TenantID:           "tenant_1",
		RoomID:             "room_confirm",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || res.Status != "succeeded" || roomSvc.deleteCalls != 1 {
		t.Fatalf("pre-Wave-3 pending confirmation card failed: status=%q outcome=%q calls=%d err=%v", res.Status, res.Outcome, roomSvc.deleteCalls, err)
	}
}

func TestAgentTierBAtomicInTxTOCTOUConflictAndNoPreRead(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)

	// 1. Room update: interleaved change inside service tx returns 409 without app pre-read.
	roomSvc := &fakeAgentRoomLifecycleService{
		rooms: map[string]httpapi.Room{"room_1": sampleRoom("room_1", "tenant_1", "Ops")},
	}
	roomApp, _ := newInboxRoomPinsTestApp(auth, nil, roomSvc, nil)
	updVer := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id": "room_1",
		"name":    "Ops v2",
		"dry_run": true,
	})).ExpectedStateVersion

	roomSvc.getCalls = 0
	roomSvc.beforeUpdateVersionCheckFn = func(r *httpapi.Room) {
		r.Name = "Concurrent Rename"
		r.UpdatedAt = r.UpdatedAt.Add(3 * time.Minute)
	}
	assertVersionConflict409(t, invokeAgentJSON(roomApp.updateAgentRoom, http.MethodPost, "/api/agent/v1/rooms/update", map[string]any{
		"room_id":                "room_1",
		"name":                   "Ops v2",
		"expected_state_version": updVer,
	}))
	if roomSvc.getCalls != 0 || roomSvc.updateCalls != 0 {
		t.Fatalf("expected zero app pre-reads and zero writes on atomic update conflict, getCalls=%d updateCalls=%d", roomSvc.getCalls, roomSvc.updateCalls)
	}
	roomSvc.beforeUpdateVersionCheckFn = nil

	// 2. Room archive: interleaved change inside service tx returns 409 without app pre-read.
	arcVer := decodeDryRunPlan(t, invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":  "room_1",
		"archived": true,
		"dry_run":  true,
	})).ExpectedStateVersion

	roomSvc.getCalls = 0
	roomSvc.beforeArchiveVersionCheckFn = func(r *httpapi.Room) {
		now := r.UpdatedAt.Add(4 * time.Minute)
		r.ArchivedAt = &now
		r.UpdatedAt = now
	}
	assertVersionConflict409(t, invokeAgentJSON(roomApp.updateAgentRoomArchive, http.MethodPost, "/api/agent/v1/rooms/archive", map[string]any{
		"room_id":                "room_1",
		"archived":               true,
		"expected_state_version": arcVer,
	}))
	if roomSvc.getCalls != 0 || roomSvc.archiveCall != 0 {
		t.Fatalf("expected zero app pre-reads and zero writes on atomic archive conflict, getCalls=%d archiveCalls=%d", roomSvc.getCalls, roomSvc.archiveCall)
	}
	roomSvc.beforeArchiveVersionCheckFn = nil

	// 3. Wiki annotation update: interleaved change inside service tx returns 409 without app pre-read.
	wikiSvc := &fakeAgentWikiPersonalService{
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_1": sampleWikiAnnotation("wanno_1", "tenant_1"),
		},
	}
	wikiApp, _ := newWikiPersonalTestApp(auth, wikiSvc, nil)
	wikiVer := decodeDryRunPlan(t, invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id": "wanno_1",
		"content":       "Updated fact",
		"dry_run":       true,
	})).ExpectedStateVersion

	wikiSvc.getAnnotationCalls = 0
	wikiSvc.beforeUpdateVersionCheckFn = func(item *document.WikiPageAnnotation) {
		item.Content = "Concurrent edit"
		item.UpdatedAt = item.UpdatedAt.Add(5 * time.Minute)
	}
	assertVersionConflict409(t, invokeAgentJSON(wikiApp.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id":          "wanno_1",
		"content":                "Updated fact",
		"expected_state_version": wikiVer,
	}))
	if wikiSvc.getAnnotationCalls != 0 || wikiSvc.updateCalls != 0 {
		t.Fatalf("expected zero app pre-reads and zero writes on atomic wiki update conflict, getCalls=%d updateCalls=%d", wikiSvc.getAnnotationCalls, wikiSvc.updateCalls)
	}
}

func TestAgentWikiAnnotationUpdateDryRunValidationAndNormalization(t *testing.T) {
	t.Parallel()

	auth := newParityPolicyAuth("anotherme", agentcredential.PolicyModeDefault, "", false)
	wikiSvc := &fakeAgentWikiPersonalService{
		annotations: map[string]document.WikiPageAnnotation{
			"wanno_1": sampleWikiAnnotation("wanno_1", "tenant_1"),
		},
	}
	app, _ := newWikiPersonalTestApp(auth, wikiSvc, nil)

	invalidPayloads := []struct {
		name string
		body map[string]any
	}{
		{"whitespace_only_content", map[string]any{"annotation_id": "wanno_1", "content": "   \n\t  "}},
		{"control_byte_content", map[string]any{"annotation_id": "wanno_1", "content": "bad\x07control"}},
		{"overlong_content", map[string]any{"annotation_id": "wanno_1", "content": strings.Repeat("a", document.MaxWikiAnnotationContentRunes+1)}},
		{"newline_target_section", map[string]any{"annotation_id": "wanno_1", "target_section": "Overview\nInjected"}},
		{"tab_target_section", map[string]any{"annotation_id": "wanno_1", "target_section": "Overview\tInjected"}},
		{"overlong_target_section", map[string]any{"annotation_id": "wanno_1", "target_section": strings.Repeat("s", document.MaxWikiAnnotationTargetSectionRunes+1)}},
	}
	for _, tc := range invalidPayloads {
		dryBody := make(map[string]any, len(tc.body)+1)
		for k, v := range tc.body {
			dryBody[k] = v
		}
		dryBody["dry_run"] = true

		dryRec := invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", dryBody)
		applyRec := invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", tc.body)
		if dryRec.Code != http.StatusBadRequest || applyRec.Code != http.StatusBadRequest {
			t.Fatalf("%s: dry=%d apply=%d want 400 dryBody=%s applyBody=%s",
				tc.name, dryRec.Code, applyRec.Code, dryRec.Body.String(), applyRec.Body.String())
		}
	}
	if wikiSvc.updateCalls != 0 {
		t.Fatalf("invalid updates mutated wiki service: calls=%d", wikiSvc.updateCalls)
	}

	// Leading/trailing whitespace is trimmed before diffing so frozen_diff reflects normalized values.
	plan := decodeDryRunPlan(t, invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id":  "wanno_1",
		"target_section": "  Security  ",
		"content":        "  Enforce row lock.  ",
		"dry_run":        true,
	}))
	if plan.AffectedCount != 1 || len(plan.FrozenDiff.Changes) != 2 {
		t.Fatalf("unexpected normalized plan: %+v", plan)
	}
	if derefString(plan.FrozenDiff.Changes[0].After) != "Security" || derefString(plan.FrozenDiff.Changes[1].After) != "Enforce row lock." {
		t.Fatalf("expected trimmed normalized fields in frozen_diff, got %+v", plan.FrozenDiff.Changes)
	}

	// Whitespace-padded copy of existing values is recognized as an idempotent no-op.
	noopPlan := decodeDryRunPlan(t, invokeAgentJSON(app.updateAgentWikiAnnotation, http.MethodPost, "/api/agent/v1/wiki/annotations/update", map[string]any{
		"annotation_id":  "wanno_1",
		"target_section": "  Architecture  ",
		"content":        "  Use Thin Agent API Facade.  ",
		"dry_run":        true,
	}))
	if noopPlan.AffectedCount != 0 || len(noopPlan.RiskFlags) != 0 {
		t.Fatalf("expected whitespace-normalized no-op plan, got %+v", noopPlan)
	}
}
