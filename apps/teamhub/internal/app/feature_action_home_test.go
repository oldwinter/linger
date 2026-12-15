package app

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/actionhome"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestActionHomeFeedAndMutesHandlersAuthzAndRoundTrip(t *testing.T) {
	fixedNow := time.Date(2026, 12, 15, 9, 30, 0, 0, time.UTC)
	prevLoader := loadActionHomeSources
	t.Cleanup(func() {
		loadActionHomeSources = prevLoader
	})

	a := &App{
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		actionHome: actionhome.New(actionhome.Config{
			StorageRoot: filepath.Join(t.TempDir(), "action-home-mutes"),
			Now:         func() time.Time { return fixedNow },
		}),
	}
	session := localAiTestSessionFor("acc_owner", "actor_human", "ten_1")

	// 1. Cross-tenant access returns 404.
	cOther, recOther := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_other/action-home",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_other"}},
		session,
	)
	a.getActionHomeFeed(cOther)
	if recOther.Code != http.StatusNotFound {
		t.Fatalf("cross-tenant status=%d want 404", recOther.Code)
	}

	// 2. Empty sources return non-null JSON arrays.
	loadActionHomeSources = func(context.Context, *App, string, string, string) actionhome.SourcesInput {
		return actionhome.SourcesInput{}
	}
	cEmpty, recEmpty := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/action-home",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	cEmpty.Set(contractParamsKey, httpapi.GetActionHomeFeedParams{})
	a.getActionHomeFeed(cEmpty)
	if recEmpty.Code != http.StatusOK {
		t.Fatalf("empty feed status=%d want 200 (body=%s)", recEmpty.Code, recEmpty.Body.String())
	}
	if strings.Contains(recEmpty.Body.String(), ":null") {
		t.Fatalf("feed must never emit null arrays: %s", recEmpty.Body.String())
	}

	// 3. Populated feed + mute + list + delete round-trip.
	loadActionHomeSources = func(context.Context, *App, string, string, string) actionhome.SourcesInput {
		return actionhome.SourcesInput{
			LookAroundItems: []lookaround.HumanOpenSuggestion{
				{
					AgentDisplayName: "Another Me",
					Suggestion: httpapi.AgentLookAroundSuggestion{
						Id:           "sug_alpha",
						AgentActorId: "actor_agent",
						Title:        "Tidy up recurring follow-up items",
						Category:     httpapi.LookAroundSuggestionCategoryCodeHealth,
						Priority:     httpapi.LookAroundSuggestionPriorityHigh,
						UpdatedAt:    fixedNow,
					},
				},
			},
			ExternalApps: []externalsource.ExternalApp{
				{Key: "gmail", DisplayName: "Gmail", SupportsReauthorization: true},
			},
			ExternalConnections: []externalsource.Connection{
				{
					ID:        "conn_gmail",
					Provider:  "gmail",
					Status:    "expired",
					Revision:  2,
					UpdatedAt: fixedNow,
				},
			},
		}
	}

	cPop, recPop := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/action-home",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	cPop.Set(contractParamsKey, httpapi.GetActionHomeFeedParams{})
	a.getActionHomeFeed(cPop)
	if recPop.Code != http.StatusOK {
		t.Fatalf("populated feed status=%d want 200", recPop.Code)
	}
	var feedResp httpapi.ActionHomeFeedResponse
	if err := json.Unmarshal(recPop.Body.Bytes(), &feedResp); err != nil {
		t.Fatalf("decode feed: %v", err)
	}
	if feedResp.Counts.Total != 2 || feedResp.Counts.LookAround != 1 || feedResp.Counts.ConnectorAlert != 1 {
		t.Fatalf("unexpected feed counts: %+v", feedResp.Counts)
	}

	// Mute look_around.code_health.
	muteLabel := "Cleanup tips"
	cMute, recMute := localAiTestContextWithSession(
		http.MethodPost,
		"/v0/tenants/ten_1/action-home/mutes",
		httpapi.ActionHomeMuteCreateRequest{
			RuleKey:  "look_around.code_health",
			Source:   httpapi.ActionHomeSourceLookAround,
			Category: "code_health",
			Label:    &muteLabel,
		},
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.createActionHomeMute(cMute)
	if recMute.Code != http.StatusOK {
		t.Fatalf("create mute status=%d want 200 (body=%s)", recMute.Code, recMute.Body.String())
	}

	// Feed now hides muted Look Around category and reports muted=1.
	cMutedFeed, recMutedFeed := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/action-home",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	cMutedFeed.Set(contractParamsKey, httpapi.GetActionHomeFeedParams{})
	a.getActionHomeFeed(cMutedFeed)
	var mutedFeedResp httpapi.ActionHomeFeedResponse
	if err := json.Unmarshal(recMutedFeed.Body.Bytes(), &mutedFeedResp); err != nil {
		t.Fatalf("decode muted feed: %v", err)
	}
	if mutedFeedResp.Counts.Total != 1 || mutedFeedResp.Counts.LookAround != 0 || mutedFeedResp.Counts.Muted != 1 {
		t.Fatalf("expected muted look_around item hidden, counts=%+v", mutedFeedResp.Counts)
	}

	// List mutes returns the rule.
	cList, recList := localAiTestContextWithSession(
		http.MethodGet,
		"/v0/tenants/ten_1/action-home/mutes",
		nil,
		gin.Params{{Key: "tenantId", Value: "ten_1"}},
		session,
	)
	a.listActionHomeMutes(cList)
	if recList.Code != http.StatusOK {
		t.Fatalf("list mutes status=%d want 200", recList.Code)
	}
	var listResp httpapi.ActionHomeMuteListResponse
	if err := json.Unmarshal(recList.Body.Bytes(), &listResp); err != nil {
		t.Fatalf("decode mutes: %v", err)
	}
	if len(listResp.Items) != 1 || listResp.Items[0].RuleKey != "look_around.code_health" {
		t.Fatalf("unexpected mutes list: %+v", listResp.Items)
	}

	// Delete mute restores reminders.
	cDel, recDel := localAiTestContextWithSession(
		http.MethodDelete,
		"/v0/tenants/ten_1/action-home/mutes/look_around.code_health",
		nil,
		gin.Params{
			{Key: "tenantId", Value: "ten_1"},
			{Key: "ruleKey", Value: "look_around.code_health"},
		},
		session,
	)
	a.deleteActionHomeMute(cDel)
	if recDel.Code != http.StatusOK {
		t.Fatalf("delete mute status=%d want 200 (body=%s)", recDel.Code, recDel.Body.String())
	}
	var delResp httpapi.ActionHomeMuteListResponse
	if err := json.Unmarshal(recDel.Body.Bytes(), &delResp); err != nil {
		t.Fatalf("decode delete resp: %v", err)
	}
	if len(delResp.Items) != 0 {
		t.Fatalf("expected empty mute list after delete, got %+v", delResp.Items)
	}
}
