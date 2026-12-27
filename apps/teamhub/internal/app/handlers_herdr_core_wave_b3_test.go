package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	agentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestHerdrCoreWaveB3EndpointsAuthZAndOpenAPIParity(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()

	newTestApp := func(caller *fakeOwnerHerdrCoreCaller, tenantID, actorID string) (*App, *gin.Engine) {
		a := &App{
			logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
			localComputers: caller,
			localComputerGetter: func(_ context.Context, computerID string) (agentruntimestate.LocalComputer, error) {
				return agentruntimestate.LocalComputer{
					ComputerID:  computerID,
					DisplayName: "Dev Mac",
					Status:      "online",
					LastSeenAt:  &now,
					Owner: agentruntimestate.LocalComputerOwner{
						TenantID:     "tenant-1",
						OwnerActorID: "actor-owner",
					},
				}, nil
			},
		}
		engine := gin.New()
		inject := func(c *gin.Context) {
			c.Set("request_id", "req-b3")
			if actorID != "" {
				c.Set(principalKey, testPrincipal("acct-1", tenantID, actorID, "tok-1", time.Now().Add(time.Hour)))
			} else {
				c.Set(principalKey, principal{})
			}
			c.Next()
		}
		engine.GET("/api/v1/computers/:computerId/herdr-core/sleep-settings", inject, a.getHerdrCoreSleepSettings)
		engine.PUT("/api/v1/computers/:computerId/herdr-core/sleep-settings", inject, a.updateHerdrCoreSleepSettings)
		engine.GET("/api/v1/computers/:computerId/herdr-core/archive", inject, a.listHerdrCoreArchive)
		engine.POST("/api/v1/computers/:computerId/herdr-core/archive", inject, a.createHerdrCoreArchive)
		engine.GET("/api/v1/computers/:computerId/herdr-core/archive/conversation", inject, a.getHerdrCoreArchiveConversation)
		engine.POST("/api/v1/computers/:computerId/herdr-core/archive/reopen", inject, a.reopenHerdrCoreArchive)
		engine.DELETE("/api/v1/computers/:computerId/herdr-core/archive/:id", inject, a.deleteHerdrCoreArchive)
		engine.GET("/api/v1/computers/:computerId/herdr-core/rewind/points", inject, a.listHerdrCoreRewindPoints)
		engine.GET("/api/v1/computers/:computerId/herdr-core/rewind/preview", inject, a.previewHerdrCoreRewind)
		engine.POST("/api/v1/computers/:computerId/herdr-core/rewind", inject, a.executeHerdrCoreRewind)
		engine.POST("/api/v1/computers/:computerId/herdr-core/branch", inject, a.branchHerdrCoreSession)
		engine.GET("/api/v1/computers/:computerId/herdr-core/search", inject, a.searchHerdrCoreSessions)
		engine.PUT("/api/v1/computers/:computerId/herdr-core/mutes", inject, a.updateHerdrCoreMutes)
		engine.PUT("/api/v1/computers/:computerId/herdr-core/pins", inject, a.updateHerdrCorePins)
		engine.GET("/api/v1/computers/:computerId/herdr-core/scheduled-send", inject, a.listHerdrCoreScheduledSends)
		engine.PUT("/api/v1/computers/:computerId/herdr-core/scheduled-send", inject, a.putHerdrCoreScheduledSend)
		engine.DELETE("/api/v1/computers/:computerId/herdr-core/scheduled-send", inject, a.deleteHerdrCoreScheduledSend)
		engine.POST("/api/v1/computers/:computerId/herdr-core/schedule-resume", inject, a.scheduleHerdrCoreResume)
		engine.DELETE("/api/v1/computers/:computerId/herdr-core/schedule-resume", inject, a.deleteHerdrCoreScheduledResume)
		engine.GET("/api/v1/computers/:computerId/herdr-core/models", inject, a.listHerdrCoreModels)
		engine.POST("/api/v1/computers/:computerId/herdr-core/permission-mode", inject, a.setHerdrCorePermissionMode)
		engine.GET("/api/v1/computers/:computerId/herdr-core/recap", inject, a.getHerdrCoreRecap)
		engine.POST("/api/v1/computers/:computerId/herdr-core/recap", inject, a.generateHerdrCoreRecap)
		engine.POST("/api/v1/computers/:computerId/herdr-core/replies", inject, a.suggestHerdrCoreReplies)
		engine.GET("/api/v1/computers/:computerId/herdr-core/landed", inject, a.checkHerdrCoreLanded)
		return a, engine
	}

	t.Run("room-agent /call rejects every Wave B3 tool as owner-only", func(t *testing.T) {
		b3Tools := []agentapi.HerdrCoreToolName{
			agentapi.SleepSettingsGet,
			agentapi.SleepSettingsSet,
			agentapi.ArchiveList,
			agentapi.ArchiveCreate,
			agentapi.ArchiveConversation,
			agentapi.ArchiveReopen,
			agentapi.ArchiveDelete,
			agentapi.RewindPoints,
			agentapi.RewindPreview,
			agentapi.Rewind,
			agentapi.Branch,
			agentapi.Search,
			agentapi.MutesSet,
			agentapi.PinsSet,
			agentapi.ScheduledSendList,
			agentapi.ScheduledSendSet,
			agentapi.ScheduledSendDelete,
			agentapi.ScheduleResumeSet,
			agentapi.ScheduleResumeDelete,
			agentapi.ModelsList,
			agentapi.PermissionModeSet,
			agentapi.RecapGet,
			agentapi.RecapGenerate,
			agentapi.RepliesGenerate,
			agentapi.LandedCheck,
		}
		for _, tool := range b3Tools {
			if !tool.Valid() {
				t.Fatalf("expected generated tool %q to be valid", tool)
			}
			if !isOwnerOnlyHerdrCoreAgentTool(tool) {
				t.Fatalf("expected %q to be blocked for room agents", tool)
			}
		}
	})

	t.Run("non-owner actor receives 403 and other tenant receives 404 across B3 mutations and reads", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{result: map[string]any{}}
		_, nonOwnerEngine := newTestApp(caller, "tenant-1", "actor-other")
		_, otherTenantEngine := newTestApp(caller, "tenant-2", "actor-owner")

		cases := []struct {
			method string
			path   string
			body   string
		}{
			{http.MethodGet, "/api/v1/computers/comp-1/herdr-core/sleep-settings", ""},
			{http.MethodPut, "/api/v1/computers/comp-1/herdr-core/sleep-settings", `{"auto_sleep_enabled":true}`},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/archive", `{"address":"t1"}`},
			{http.MethodDelete, "/api/v1/computers/comp-1/herdr-core/archive/arc-1", ""},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/rewind", `{"address":"t1","message_id":"m1","mode":"code"}`},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/branch", `{"address":"t1","message_id":"m1","mode":"after"}`},
			{http.MethodPut, "/api/v1/computers/comp-1/herdr-core/mutes", `{"address":"t1","muted":true}`},
			{http.MethodPut, "/api/v1/computers/comp-1/herdr-core/pins", `{"address":"t1","pinned":true}`},
			{http.MethodPut, "/api/v1/computers/comp-1/herdr-core/scheduled-send", `{"address":"t1","text":"hi"}`},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/schedule-resume", `{"address":"t1"}`},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/permission-mode", `{"address":"t1","mode":"auto"}`},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/recap", `{"address":"t1"}`},
			{http.MethodPost, "/api/v1/computers/comp-1/herdr-core/replies", `{"address":"t1"}`},
			{http.MethodGet, "/api/v1/computers/comp-1/herdr-core/landed?cwd=/repo", ""},
		}
		for _, tc := range cases {
			req1 := httptest.NewRequest(tc.method, tc.path, bytes.NewBufferString(tc.body))
			req1.Header.Set("Content-Type", "application/json")
			rec1 := httptest.NewRecorder()
			nonOwnerEngine.ServeHTTP(rec1, req1)
			if rec1.Code != http.StatusForbidden {
				t.Fatalf("%s %s non-owner status=%d want 403 body=%s", tc.method, tc.path, rec1.Code, rec1.Body.String())
			}

			req2 := httptest.NewRequest(tc.method, tc.path, bytes.NewBufferString(tc.body))
			req2.Header.Set("Content-Type", "application/json")
			rec2 := httptest.NewRecorder()
			otherTenantEngine.ServeHTTP(rec2, req2)
			if rec2.Code != http.StatusNotFound {
				t.Fatalf("%s %s wrong-tenant status=%d want 404 body=%s", tc.method, tc.path, rec2.Code, rec2.Body.String())
			}
		}
	})

	t.Run("runtime HTTP responses decode cleanly into generated OpenAPI structs", func(t *testing.T) {
		caller := &fakeOwnerHerdrCoreCaller{}
		_, engine := newTestApp(caller, "tenant-1", "actor-owner")

		// 1. Sleep Settings
		caller.result = map[string]any{
			"auto_sleep_enabled":            false,
			"pty_emergency_archive_enabled": false,
			"idle_timeout_seconds":          1800,
			"rest_shell_timeout_seconds":    3600,
		}
		rec := httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/sleep-settings", nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("sleep-settings GET status=%d body=%s", rec.Code, rec.Body.String())
		}
		var sleepResp httpapi.HerdrCoreSleepSettings
		if err := json.Unmarshal(rec.Body.Bytes(), &sleepResp); err != nil || sleepResp.AutoSleepEnabled {
			t.Fatalf("sleep-settings decode err=%v resp=%+v", err, sleepResp)
		}

		// 2. Archive list & create & delete
		caller.result = map[string]any{
			"entries": []any{
				map[string]any{
					"id":          "arc-1",
					"source":      "archive",
					"archived_at": "2026-12-25T10:00:00Z",
					"read_only":   false,
				},
			},
		}
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/archive", nil))
		var arcList httpapi.HerdrCoreArchiveListResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &arcList) != nil || len(arcList.Entries) != 1 {
			t.Fatalf("archive list status=%d body=%s", rec.Code, rec.Body.String())
		}

		caller.result = map[string]any{
			"entry": map[string]any{
				"id":          "arc-2",
				"source":      "archive",
				"archived_at": "2026-12-25T10:00:00Z",
				"read_only":   false,
			},
		}
		req := httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/archive", bytes.NewBufferString(`{"address":"t1"}`))
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		var arcCreated httpapi.HerdrCoreArchiveCreateResponse
		if rec.Code != http.StatusCreated || json.Unmarshal(rec.Body.Bytes(), &arcCreated) != nil || arcCreated.Entry.Id != "arc-2" {
			t.Fatalf("archive create status=%d body=%s", rec.Code, rec.Body.String())
		}

		// 3. Rewind preview & execute & branch
		caller.result = map[string]any{
			"checkpoint_id":  "cp-1",
			"message_id":     "m1",
			"affected_files": 2,
			"lines_added":    5,
			"lines_removed":  3,
			"files":          []string{"a.go", "b.go"},
		}
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/rewind/preview?address=t1&message_id=m1", nil))
		var previewResp httpapi.HerdrCoreRewindPreviewResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &previewResp) != nil || previewResp.AffectedFiles != 2 {
			t.Fatalf("rewind preview status=%d body=%s", rec.Code, rec.Body.String())
		}

		caller.result = map[string]any{
			"address":            "t1",
			"message_id":         "m1",
			"mode":               "both",
			"undo_checkpoint_id": "cp-before",
			"affected_files":     2,
			"lines_added":        5,
			"lines_removed":      3,
			"conversation_cut":   true,
			"code_restored":      true,
			"rewound_at":         "2026-12-25T10:00:00Z",
		}
		req = httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/rewind", bytes.NewBufferString(`{"address":"t1","message_id":"m1","mode":"both"}`))
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		var rewindResp httpapi.HerdrCoreRewindResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &rewindResp) != nil || rewindResp.UndoCheckpointId == nil || *rewindResp.UndoCheckpointId != "cp-before" {
			t.Fatalf("rewind execute status=%d body=%s", rec.Code, rec.Body.String())
		}

		caller.result = map[string]any{
			"branch_id":       "br-1",
			"source_address":  "t1",
			"new_address":     "t2",
			"message_id":      "m1",
			"mode":            "after",
			"seed_item_count": 3,
			"created_at":      "2026-12-25T10:00:00Z",
		}
		req = httptest.NewRequest(http.MethodPost, "/api/v1/computers/comp-1/herdr-core/branch", bytes.NewBufferString(`{"address":"t1","message_id":"m1","mode":"after"}`))
		req.Header.Set("Content-Type", "application/json")
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, req)
		var branchResp httpapi.HerdrCoreBranchResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &branchResp) != nil || branchResp.BranchId != "br-1" {
			t.Fatalf("branch status=%d body=%s", rec.Code, rec.Body.String())
		}

		// 4. Search, Mutes, Pins, Models, PermissionMode, Recap, Replies, Landed
		caller.result = map[string]any{
			"query": "cafe",
			"hits": []any{
				map[string]any{"session_key": "pane:t1", "snippet": "Inspect cafe", "score": 20},
			},
		}
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/search?q=cafe", nil))
		var searchResp httpapi.HerdrCoreSearchResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &searchResp) != nil || len(searchResp.Hits) != 1 {
			t.Fatalf("search status=%d body=%s", rec.Code, rec.Body.String())
		}

		caller.result = map[string]any{
			"repo_root":  "/repo",
			"branch":     "feat/x",
			"base":       "main",
			"branch_oid": "1111111111111111111111111111111111111111",
			"base_oid":   "2222222222222222222222222222222222222222",
			"landed":     true,
			"status":     "squashed",
			"cached":     false,
			"checked_at": "2026-12-25T10:00:00Z",
		}
		rec = httptest.NewRecorder()
		engine.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/computers/comp-1/herdr-core/landed?cwd=/repo&branch=feat/x&base=main", nil))
		var landedResp httpapi.HerdrCoreLandedResponse
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &landedResp) != nil || !landedResp.Landed || landedResp.Status != "squashed" {
			t.Fatalf("landed status=%d body=%s", rec.Code, rec.Body.String())
		}
	})
}
