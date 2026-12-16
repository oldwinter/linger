package integration_test

import (
	"net/http"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
)

// TestWebSiteAuthorizationFlowAndReceipts verifies the full PR 4 TeamHub
// lifecycle:
//  1. Unapproved check with request_if_missing=false returns 200 authorized=false
//     without posting any card (used by Local Daemon L5 verification).
//  2. Default check (request_if_missing=true) posts a blocking web_site_auth
//     card and returns 409 login_site_requested; repeated checks reuse the card.
//  3. Approving the card with approval_scope="always" saves a grant keyed by
//     (Human + Agent + registrable domain) and wakes the Agent; subdomain URLs
//     on the same registrable domain now check as authorized=true.
//  4. Recording signed-in receipts aggregates page_count per Run in one
//     non-waking room_notice message.
//  5. The Human can list and revoke active site grants, immediately causing
//     subsequent L5 checks to return authorized=false.
func TestWebSiteAuthorizationFlowAndReceipts(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)

	// 1. L5 check (request_if_missing=false) returns 200 authorized=false.
	status, body := postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-authorizations/check", map[string]any{
		"url":                "https://docs.github.com/en/private",
		"request_if_missing": false,
	})
	if status != http.StatusOK {
		t.Fatalf("L5 check status=%d body=%s", status, body)
	}
	var checkResp struct {
		Authorized bool   `json:"authorized"`
		SiteDomain string `json:"site_domain"`
		Scope      string `json:"scope"`
		GrantID    string `json:"grant_id"`
		TenantID   string `json:"tenant_id"`
		AgentID    string `json:"agent_id"`
	}
	decode(t, body, &checkResp)
	if checkResp.Authorized || checkResp.SiteDomain != "github.com" || checkResp.AgentID == "" || checkResp.TenantID == "" {
		t.Fatalf("unexpected L5 unauthorized check: %+v", checkResp)
	}

	// 2. Default check posts blocking web_site_auth card and returns 409 login_site_requested.
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-authorizations/check", map[string]any{
		"url": "https://docs.github.com/en/private",
	})
	var authFailure struct {
		Error struct {
			Code    string `json:"code"`
			Details struct {
				SiteDomain    string `json:"site_domain"`
				MessageID     string `json:"message_id"`
				InteractionID string `json:"interaction_id"`
			} `json:"details"`
		} `json:"error"`
	}
	decode(t, body, &authFailure)
	if status != http.StatusConflict || authFailure.Error.Code != "login_site_requested" ||
		authFailure.Error.Details.SiteDomain != "github.com" || authFailure.Error.Details.InteractionID == "" {
		t.Fatalf("check missing grant: %d %s", status, body)
	}
	decisionID := authFailure.Error.Details.InteractionID
	cardMsgID := authFailure.Error.Details.MessageID

	// Second check for another URL on the same registrable domain reuses the pending card.
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-authorizations/check", map[string]any{
		"url": "https://gist.github.com/secret",
	})
	var secondFailure struct {
		Error struct {
			Code    string `json:"code"`
			Details struct {
				MessageID     string `json:"message_id"`
				InteractionID string `json:"interaction_id"`
			} `json:"details"`
		} `json:"error"`
	}
	decode(t, body, &secondFailure)
	if status != http.StatusConflict || secondFailure.Error.Details.InteractionID != decisionID || secondFailure.Error.Details.MessageID != cardMsgID {
		t.Fatalf("expected reused card %s/%s, got %d %s", decisionID, cardMsgID, status, body)
	}

	// 3. Human approves with approval_scope="always".
	code, _, decideBody := env.request(alice, http.MethodPost, "/v0/decisions/"+decisionID, map[string]any{
		"expected_version": 1,
		"decision":         "approve",
		"approval_scope":   "always",
	}, "")
	if code != http.StatusOK {
		t.Fatalf("approve web_site_auth status=%d body=%s", code, decideBody)
	}

	// Check on another subdomain WITHOUT X-TeamHub-Context header (exact Daemon
	// L5 wire request) now succeeds with authorized=true.
	status, body = postAgentInRoom(t, env, issued.AccessToken, "", "/api/agent/v1/web/site-authorizations/check", map[string]any{
		"url":                "https://api.github.com/repos/private",
		"request_if_missing": false,
	})
	if status != http.StatusOK {
		t.Fatalf("post-approve check status=%d body=%s", status, body)
	}
	checkResp = struct {
		Authorized bool   `json:"authorized"`
		SiteDomain string `json:"site_domain"`
		Scope      string `json:"scope"`
		GrantID    string `json:"grant_id"`
		TenantID   string `json:"tenant_id"`
		AgentID    string `json:"agent_id"`
	}{}
	decode(t, body, &checkResp)
	if !checkResp.Authorized || checkResp.SiteDomain != "github.com" || checkResp.Scope != "always" || checkResp.GrantID == "" {
		t.Fatalf("unexpected authorized check: %+v", checkResp)
	}

	// 4. Record two receipts in the same Run -> aggregated into one room_notice message.
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-receipts", map[string]any{
		"site_domain":     "github.com",
		"run_id":          "run_site_receipt_1",
		"pages_increment": 1,
	})
	if status != http.StatusOK {
		t.Fatalf("receipt 1 status=%d body=%s", status, body)
	}
	var receipt1 struct {
		MessageID  string `json:"message_id"`
		SiteDomain string `json:"site_domain"`
		PageCount  int    `json:"page_count"`
	}
	decode(t, body, &receipt1)
	if receipt1.MessageID == "" || receipt1.SiteDomain != "github.com" || receipt1.PageCount != 1 {
		t.Fatalf("unexpected receipt 1: %+v", receipt1)
	}

	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-receipts", map[string]any{
		"site_domain":     "docs.github.com",
		"run_id":          "run_site_receipt_1",
		"pages_increment": 2,
	})
	if status != http.StatusOK {
		t.Fatalf("receipt 2 status=%d body=%s", status, body)
	}
	var receipt2 struct {
		MessageID  string `json:"message_id"`
		SiteDomain string `json:"site_domain"`
		PageCount  int    `json:"page_count"`
	}
	decode(t, body, &receipt2)
	if receipt2.MessageID != receipt1.MessageID || receipt2.PageCount != 3 {
		t.Fatalf("expected aggregated receipt %s with page_count=3, got %+v", receipt1.MessageID, receipt2)
	}

	// Verify the Room message reflects the updated non-waking web_site_access notice.
	msgCode, _, msgBody := env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/messages/"+receipt1.MessageID, nil, "")
	if msgCode != http.StatusOK {
		t.Fatalf("get receipt message status=%d", msgCode)
	}
	if !strings.Contains(string(msgBody), `"web_site_access"`) || !strings.Contains(string(msgBody), `"page_count":3`) {
		t.Fatalf("expected updated web_site_access notice, got %s", msgBody)
	}

	// 5. Human lists grants, sees github.com, revokes it, and L5 check returns authorized=false.
	listCode, _, listBody := env.request(alice, http.MethodGet, "/v0/web-search/site-authorizations", nil, "")
	if listCode != http.StatusOK {
		t.Fatalf("list site auths status=%d", listCode)
	}
	var listed struct {
		Items []struct {
			ID         string `json:"id"`
			SiteDomain string `json:"site_domain"`
			Scope      string `json:"scope"`
		} `json:"items"`
	}
	decode(t, listBody, &listed)
	if len(listed.Items) != 1 || listed.Items[0].ID != checkResp.GrantID || listed.Items[0].SiteDomain != "github.com" {
		t.Fatalf("unexpected listed grants: %+v", listed.Items)
	}

	delCode, _, delBody := env.request(alice, http.MethodDelete, "/v0/web-search/site-authorizations/"+checkResp.GrantID, nil, "")
	if delCode != http.StatusNoContent {
		t.Fatalf("revoke grant status=%d body=%s", delCode, delBody)
	}

	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-authorizations/check", map[string]any{
		"url":                "https://github.com/org/repo",
		"request_if_missing": false,
	})
	if status != http.StatusOK {
		t.Fatalf("post-revoke check status=%d body=%s", status, body)
	}
	decode(t, body, &checkResp)
	if checkResp.Authorized {
		t.Fatalf("expected authorized=false after revoke, got %+v", checkResp)
	}
	status, body = postAgentInRoom(t, env, issued.AccessToken, roomID, "/api/agent/v1/web/site-receipts", map[string]any{
		"site_domain": "github.com", "run_id": "run_site_receipt_1",
	})
	if status != http.StatusForbidden || countRows(t, env, "SELECT count(*) FROM web_site_access_receipts WHERE message_id=$1 AND page_count=3", receipt1.MessageID) != 1 {
		t.Fatalf("revoked grant allowed receipt update: %d %s", status, body)
	}

}

func TestWebSiteAuthorizationInputAndReceiptScope(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, _, issued, room := newAgentCLIIdentity(t)
	post := func(route string, payload map[string]any, want int, errorCode string) {
		t.Helper()
		code, body := postAgentInRoom(t, env, issued.AccessToken, room, "/api/agent/v1/web/"+route, payload)
		if code != want || !strings.Contains(string(body), `"code":"`+errorCode+`"`) {
			t.Fatalf("%s %q: %d %s", route, payload, code, body)
		}
	}
	for _, raw := range []string{
		"example.com", "http://127.1:8080/admin", "http://0177.0.0.1", "http://0x7f000001", "https://metadata.goog",
		"https://g\u0456thub.com", "https://example.com:99999", "https://github.com/\x00",
	} {
		post("site-authorizations/check", map[string]any{"url": raw, "request_if_missing": true}, http.StatusBadRequest, "invalid_input")
	}
	if countRows(t, env, "SELECT count(*) FROM decisions WHERE kind='web_site_auth'") != 0 {
		t.Fatal("invalid site requests posted a decision")
	}
	for _, field := range []string{"run_id", "site_domain", "url"} {
		for _, control := range []string{"\x00", "\n", "\u0085"} {
			payload := map[string]any{"site_domain": "github.com", "url": "https://github.com", "run_id": "run_receipt"}
			payload[field] = payload[field].(string) + control
			post("site-receipts", payload, http.StatusBadRequest, "invalid_request")
		}
	}
	post("site-receipts", map[string]any{"site_domain": "github.com", "url": "https://gitlab.com"}, http.StatusBadRequest, "invalid_request")
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO web_site_authorizations
 (id,tenant_id,human_actor_id,agent_actor_id,site_domain,scope,status,expires_at) VALUES
 ('expired', 'tenant_acme','actor_acme_alice','actor_acme_official','github.com','once','active',now()-interval '1 second'),
 ('other_human','tenant_acme','actor_acme_bob','actor_acme_official','github.com','always','active',NULL),
 ('other_agent','tenant_acme','actor_acme_alice','actor_other','github.com','always','active',NULL),
 ('other_tenant','tenant_other','actor_acme_alice','actor_acme_official','github.com','always','active',NULL)`); err != nil {
		t.Fatal(err)
	}
	for _, domain := range []string{"github.com", "never-authorized.example.com"} {
		post("site-receipts", map[string]any{"site_domain": domain}, http.StatusForbidden, "forbidden")
	}
	if countRows(t, env, "SELECT count(*) FROM web_site_access_receipts") != 0 {
		t.Fatal("invalid or ungranted receipt was persisted")
	}
}

func TestWebSearchRestrictedRoomRuns(t *testing.T) {
	allowParallelIntegrationTest(t)
	const signingKey = "0123456789abcdef0123456789abcdef"
	env, _, issued, room := newAgentCLIIdentity(t, withConfig(func(c *config.Config) { c.SigningKey = signingKey }))
	if _, err := env.pool.Exec(t.Context(), `INSERT INTO web_site_authorizations
 (id,tenant_id,human_actor_id,agent_actor_id,site_domain,scope,status)
 VALUES ('grant', 'tenant_acme','actor_acme_alice','actor_acme_official','github.com','always','active')`); err != nil {
		t.Fatal(err)
	}
	forEachRestrictedRoomRun(t, env, signingKey, room, func(caller, token string) {
		for _, tc := range []struct {
			name, route string
			payload     map[string]any
		}{
			{"grant", "site-authorizations/check", map[string]any{"url": "https://github.com", "request_if_missing": false}},
			{"card", "site-authorizations/check", map[string]any{"url": "https://example.com", "request_if_missing": true}},
			{"receipt", "site-receipts", map[string]any{"site_domain": "github.com", "pages_increment": 5}},
			{"notice", "search-notices", map[string]any{"kind": "setup_tip"}},
			{"config_read", "local-search/config", map[string]any{}},
			{"config_write", "local-search/config", map[string]any{"enabled": false}},
		} {
			t.Run(caller+"/"+tc.name, func(t *testing.T) {
				code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/web/"+tc.route, token, nil, tc.payload)
				if code != http.StatusForbidden {
					t.Fatalf("%s: %d %s", tc.route, code, body)
				}
			})
		}
		if caller == "ExternalNonOwner" {
			for route, payload := range map[string]map[string]any{
				"backends/query": {"include_quota": false},
				"search":         {"query": "example"},
			} {
				code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/web/"+route, token, nil, payload)
				if (route == "backends/query" && code != http.StatusOK) || (route == "search" && code != http.StatusServiceUnavailable) ||
					strings.Contains(string(body), `"local_search"`) || strings.Contains(string(body), `"tip_posted"`) {
					t.Fatalf("unexpected restricted %s response: %d %s", route, code, body)
				}
			}
		}
	})
	if countRows(t, env, "SELECT count(*) FROM decisions WHERE kind IN ('web_site_auth','search_key')") != 0 ||
		countRows(t, env, "SELECT count(*) FROM web_site_access_receipts") != 0 {
		t.Fatal("restricted runs left a card or receipt")
	}
	code, body := postAgentInRoom(t, env, issued.AccessToken, room, "/api/agent/v1/web/search-notices", map[string]any{"kind": "setup_tip"})
	if code != http.StatusOK || !strings.Contains(string(body), `"posted":true`) {
		t.Fatalf("owner notice throttled by restricted run: %d %s", code, body)
	}
}
