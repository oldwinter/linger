package mobilegateway

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"
	"testing"

	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func TestAllowlistCoversNeedsYouPushGrantAndBlocksRestrictedRoutes(t *testing.T) {
	allowedCases := []struct {
		method string
		path   string
	}{
		{"PUT", "/v0/me/phone/push-grant"},
		{"DELETE", "/v0/me/phone/push-grant"},
		{"PUT", "/v0/me/phone/push-preferences"},
		{"GET", "/v0/mobile/relays"},
		{"POST", "/v0/mobile/relays"},
		{"GET", "/v0/tenants/tenant_1/inbox/needs-you"},
		{"PUT", "/v0/tenants/tenant_1/agents/actor_agent_1/avatar"},
		{"GET", "/v0/tenants/tenant_1/agents/actor_agent_1/avatar-image"},
		{"POST", "/v0/tenants/tenant_1/inbox/needs-you/snooze"},
		{"POST", "/v0/tenants/tenant_1/inbox/needs-you/unsnooze"},
		{"POST", "/v0/decisions/dec_1"},
		{"GET", "/v0/tenants"},
		{"GET", "/v0/tenants/tenant_1/room-activity"},
		{"PUT", "/v0/rooms/room_1/archive"},
		// Top 3 mobile routes (/v1/voice-companion/* and /v0/*).
		{"GET", "/v1/voice-companion/briefings/latest"},
		{"POST", "/v1/voice-companion/briefings/generate"},
		{"POST", "/v1/voice-companion/briefings/brief_1/playback"},
		{"GET", "/v1/voice-companion/briefings/brief_1/chapters/0/audio"},
		{"POST", "/v1/voice-companion/audio/transcribe"},
		{"GET", "/v0/tenants/tenant_1/voice-companion/briefing-context"},
		{"POST", "/v0/tenants/tenant_1/voice-companion/barge-in"},
		{"GET", "/v0/tenants/tenant_1/studio/snapshot"},
		{"GET", "/v0/tenants/tenant_1/studio/timelapse"},
		{"PUT", "/v0/me/phone/live-activity-grant"},
		{"DELETE", "/v0/me/phone/live-activity-grant"},
		{"POST", "/v0/tenants/tenant_1/quick-ask"},
		// Privacy Airlock mobile routes (overview, policy, pending gate decision).
		{"GET", "/v0/tenants/tenant_1/local-computers/comp_1/privacy-router"},
		{"PATCH", "/v0/tenants/tenant_1/local-computers/comp_1/privacy-router/policy"},
		{"POST", "/v0/tenants/tenant_1/local-computers/comp_1/privacy-router/decisions/dec_1"},
		// Personal Pinned Live Cards mobile routes.
		{"GET", "/v0/tenants/tenant_1/pinned-widgets"},
		{"POST", "/v0/tenants/tenant_1/pinned-widgets"},
		{"PATCH", "/v0/tenants/tenant_1/pinned-widgets/pw_1"},
		{"POST", "/v0/tenants/tenant_1/pinned-widgets/pw_1/briefing"},
		{"DELETE", "/v0/tenants/tenant_1/pinned-widgets/pw_1"},
		// Stateless 3-turn Agent package blind-box trial (export/import remain blocked).
		{"POST", "/v0/tenants/tenant_1/agents/package-preview-chat"},
		// Personal Life Waste Alchemy (#05 light) mobile routes.
		{"GET", "/v0/tenants/tenant_1/life-alchemy/overview"},
		{"POST", "/v0/tenants/tenant_1/life-alchemy/tickets/generate"},
		{"PATCH", "/v0/tenants/tenant_1/life-alchemy/tickets/lt_1"},
		{"POST", "/v0/tenants/tenant_1/life-alchemy/flashback/action"},
		{"POST", "/v0/tenants/tenant_1/life-alchemy/undercurrents/lue_1/action"},
		// Local Jury mobile routes (guard, debate, streaming debate, and single-card verdict post).
		{"GET", "/v0/local-arena/guard"},
		{"POST", "/v0/local-arena/debates"},
		{"POST", "/v0/local-arena/debates/stream"},
		{"POST", "/v0/rooms/room_1/jury-verdicts"},
		// Room context occupancy and tenant usage telemetry read-only routes.
		{"GET", "/v0/rooms/room_1/context-telemetry"},
		{"GET", "/v0/tenants/tenant_1/usage-summary"},
		// LingerX Helpers mobile routes.
		{"GET", "/v0/tenants/tenant_1/agents/actor_1/archive-preview"},
		{"POST", "/v0/tenants/tenant_1/agents/actor_1/archive"},
		{"POST", "/v0/tenants/tenant_1/agents/actor_1/restore"},
		{"GET", "/v0/tenants/tenant_1/agents/actor_1/helper-overview"},
		{"POST", "/v0/tenants/tenant_1/agents/actor_1/goals/wi_1/complete"},
		{"GET", "/v0/tenants/tenant_1/agents/actor_1/knowledge-sources"},
		{"POST", "/v0/tenants/tenant_1/agents/actor_1/knowledge-sources"},
		{"DELETE", "/v0/tenants/tenant_1/agents/actor_1/knowledge-sources/aks_1"},
		{"POST", "/v0/tenants/tenant_1/agents/actor_1/handoffs/preview"},
		{"POST", "/v0/tenants/tenant_1/agents/actor_1/handoffs"},
		{"GET", "/v0/tenants/tenant_1/agents/actor_1/handoffs"},
		{"POST", "/v0/tenants/tenant_1/helpers/intake-plan"},
		{"POST", "/v0/tenants/tenant_1/helpers/from-conversation"},
	}
	for _, tc := range allowedCases {
		if !allowed(tc.method, tc.path) {
			t.Errorf("expected %s %s to be allowed", tc.method, tc.path)
		}
	}

	deniedCases := []struct {
		method string
		path   string
	}{
		{"POST", "/v0/auth/login"},
		{"POST", "/v0/account/password"},
		{"GET", "/v0/account/notification-preferences"},
		{"PUT", "/v0/account/notification-preferences"},
		{"POST", "/v0/me/phone-pairings"},
		{"GET", "/v0/me/phones"},
		{"DELETE", "/v0/me/phones/phone_1"},
		{"POST", "/v0/local/session"},
		{"GET", "/internal/health"},
		{"GET", "/api/v1/computers/comp_1/herdr-core/status"},
		{"POST", "/v0/me/desktop/handoff-state"},
		{"POST", "/v0/tenants/ten_1/agents/ag_1/export-package"},
		{"POST", "/v0/tenants/ten_1/agents/import-package"},
		{"GET", "/v0/tenants/ten_1/agents/package-preview-chat"},
		{"POST", "/v0/tenants/ten_1/agents/package-preview-chat/extra"},
		// Sensitive Privacy Router sibling routes remain blocked on mobile.
		{"PUT", "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/glossary"},
		{"DELETE", "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/sessions/s1/vault"},
		{"PATCH", "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/routing/chat"},
		{"PUT", "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/savings/reference-model"},
		// Local AI Lab admin / arena / training / compute-mesh routes remain blocked.
		{"GET", "/v0/local-arena/debates"},
		{"POST", "/v0/local-arena/guard"},
		{"GET", "/v0/rooms/room_1/jury-verdicts"},
		{"POST", "/v0/rooms/room_1/jury-verdicts/extra"},
		{"POST", "/v0/rooms/room_1/context-telemetry"},
		{"POST", "/v0/tenants/ten_1/usage-summary"},
		{"POST", "/v0/local-arena/battles"},
		{"POST", "/v0/local-arena/battles/battle_1/vote"},
		{"GET", "/v0/local-arena/scoreboard"},
		{"GET", "/v0/local-arena/self-refine/proposals"},
		{"POST", "/v0/local-arena/self-refine/run"},
		{"GET", "/v0/lora-forge/overview"},
		{"GET", "/v0/local-benchmarks/leaderboard"},
		{"GET", "/v0/local-computers/comp_1/compute-mesh"},
		// Desktop/web-only Voice Companion routes remain blocked.
		{"POST", "/v1/voice-companion/dj/speak"},
		{"GET", "/v1/voice-companion/voices"},
		{"PUT", "/v1/voice-companion/voices/assignments/host"},
		{"GET", "/v1/voice-companion/meeting-coach/state"},
		{"POST", "/v1/voice-companion/meeting-coach/mode"},
		{"POST", "/v1/voice-companion/meeting-coach/cards/c1/pin"},
		{"DELETE", "/v1/voice-companion/briefings/brief_1/chapters/0/audio"},
		// Unexpected methods or nested paths under pinned-widgets stay blocked.
		{"PUT", "/v0/tenants/ten_1/pinned-widgets/pw_1"},
		// Unexpected methods or nested paths under LingerX Helpers stay blocked.
		{"POST", "/v0/tenants/ten_1/agents/ag_1/archive-preview"},
		{"DELETE", "/v0/tenants/ten_1/agents/ag_1/archive"},
		{"GET", "/v0/tenants/ten_1/helpers/from-conversation"},
		{"POST", "/v0/tenants/ten_1/agents/ag_1/knowledge-sources/aks_1"},
		{"GET", "/v0/tenants/ten_1/pinned-widgets/pw_1/extra"},
		{"DELETE", "/v0/tenants/ten_1/pinned-widgets"},
		// Unexpected methods or nested paths under life-alchemy stay blocked.
		{"DELETE", "/v0/tenants/ten_1/life-alchemy/tickets/lt_1"},
		{"GET", "/v0/tenants/ten_1/life-alchemy/tickets/lt_1/raw"},
		{"POST", "/v0/tenants/ten_1/life-alchemy/overview"},
		{"DELETE", "/v0/tenants/ten_1/life-alchemy/undercurrents/lue_1/action"},
		// Path traversal, duplicate slashes, trailing slashes, encoded delimiters, and control chars.
		{"GET", "///v0/me///"},
		{"GET", "/v0/me/"},
		{"GET", "/v0//me"},
		{"GET", "/v0/rooms/./members"},
		{"GET", "/v0/rooms/../members"},
		{"GET", "/v0/rooms/r1..r2/members"},
		{"GET", "/v0/rooms/%2e%2e/members"},
		{"GET", "/v0/rooms/r1%2fadmin/members"},
		{"GET", "/v0/rooms/r1%5cadmin/members"},
		{"GET", "/v0/rooms/r1\\admin/members"},
		{"GET", "/v0/rooms/r1%00/members"},
		{"GET", "/v0/rooms/r1\n/members"},
		{"GET", "/v0/me?foo=bar"},
	}
	for _, tc := range deniedCases {
		if allowed(tc.method, tc.path) {
			t.Errorf("expected %s %s to be blocked", tc.method, tc.path)
		}
	}
}

func TestAllowedVoiceMediaPolicyReadOnly(t *testing.T) {
	if !allowed("GET", "/v0/tenants/tenant_1/voice-media-policy") {
		t.Fatal("GET /v0/tenants/:tenantId/voice-media-policy should be allowed on mobile")
	}
	if allowed("PUT", "/v0/tenants/tenant_1/voice-media-policy") {
		t.Fatal("PUT /v0/tenants/:tenantId/voice-media-policy must not be allowed on mobile")
	}
	if allowed("PUT", "/v0/tenants/tenant_1/voice-settings") {
		t.Fatal("PUT /v0/tenants/:tenantId/voice-settings must not be allowed on mobile")
	}
}

func TestDispatchMobileRouteParity(t *testing.T) {
	g := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(r.URL.RequestURI()))
	}), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}})
	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, phoneKey(t))
	for i, tc := range []struct {
		path string
		want int
	}{
		{"/v0/routines/rt_1/runs/run_1/cancel/", http.StatusNotFound},
		{"/v0/routines//rt_1/runs/run_1/cancel", http.StatusNotFound},
		{"//v0/routines/rt_1/runs/run_1/cancel", http.StatusNotFound},
		{"///v0/routines///rt_1///runs///run_1///cancel///", http.StatusNotFound},
		{"/v0/routines/%20/runs/run_1/cancel", http.StatusNotFound},
		{"/v0/routines/rt_1/runs/1/cancel?x=%00", http.StatusNotFound},
		{"/v0/routines/rt_1/runs/run_1/cancel?x=a%20b", http.StatusAccepted},
	} {
		raw, err := json.Marshal(requestHead{Method: http.MethodPost, Path: tc.path})
		if err != nil {
			t.Fatal(err)
		}
		id := uint32(2*i + 1)
		phone.write(frameRequest, id, raw)
		head, body := phone.response(id)
		if head.Status != tc.want || (tc.want == http.StatusAccepted && body != tc.path) {
			t.Errorf("POST %s returned %d %q, want %d", tc.path, head.Status, body, tc.want)
		}
	}
}

func TestDispatchStripsXLingerHeadersAndRejectsEncodedPathTraversal(t *testing.T) {
	var seenHeaders http.Header
	g := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenHeaders = r.Header.Clone()
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}})

	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, phoneKey(t))

	// 1. Valid route strips X-Linger-* and X-Forwarded-* headers while keeping benign headers.
	head1, _ := json.Marshal(requestHead{
		Method: "GET",
		Path:   "/v0/me",
		Headers: map[string][]string{
			"X-Linger-Internal": {"spoofed"},
			"x-linger-actor-id": {"actor_spoof"},
			"X-Forwarded-For":   {"1.2.3.4"},
			"X-Forwarded-User":  {"admin"},
			"Authorization":     {"Bearer evil"},
			"Accept":            {"application/json"},
			"Idempotency-Key":   {"idem_123"},
		},
	})
	phone.write(frameRequest, 1, head1)
	resp1, body1 := phone.response(1)
	if resp1.Status != http.StatusOK || body1 != "ok" {
		t.Fatalf("valid dispatch status=%d body=%q", resp1.Status, body1)
	}
	for _, forbidden := range []string{"X-Linger-Internal", "X-Linger-Actor-Id", "X-Forwarded-For", "X-Forwarded-User", "Authorization"} {
		if got := seenHeaders.Get(forbidden); got != "" {
			t.Fatalf("header %s leaked to TeamHub handler: %q", forbidden, got)
		}
	}
	if seenHeaders.Get("Idempotency-Key") != "idem_123" {
		t.Fatalf("expected benign Idempotency-Key preserved, got %q", seenHeaders.Get("Idempotency-Key"))
	}

	// 2. Percent-encoded traversal in raw path is blocked with 404 before reaching TeamHub.
	seenHeaders = nil
	head2, _ := json.Marshal(requestHead{
		Method: "GET",
		Path:   "/v0/rooms/%2e%2e/members",
	})
	phone.write(frameRequest, 3, head2)
	resp2, _ := phone.response(3)
	if resp2.Status != http.StatusNotFound {
		t.Fatalf("encoded traversal status=%d want 404", resp2.Status)
	}
	if seenHeaders != nil {
		t.Fatalf("encoded traversal reached upstream TeamHub handler")
	}

	// 3. Duplicate slashes are blocked with 404.
	head3, _ := json.Marshal(requestHead{
		Method: "GET",
		Path:   "///v0/me///",
	})
	phone.write(frameRequest, 5, head3)
	resp3, _ := phone.response(5)
	if resp3.Status != http.StatusNotFound {
		t.Fatalf("duplicate slash status=%d want 404", resp3.Status)
	}
}

func TestAllowedRoomAndAgentManagement(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"POST", "/v0/tenants/tenant_1/rooms", true},
		{"PUT", "/v0/rooms/room_1/members/actor_1", true},
		{"PATCH", "/v0/tenants/tenant_1/agents/agent_1", true},
		{"PUT", "/v0/tenants/tenant_1/agents/agent_1/avatar", true},
		{"DELETE", "/v0/rooms/room_1/members/actor_1", true},
		{"DELETE", "/v0/rooms/room_1/members", false},
		{"POST", "/v0/rooms/room_1/members/actor_1", false},
		{"PATCH", "/v0/rooms/room_1", true},
		{"PUT", "/v0/rooms/room_1/pin", true},
		{"DELETE", "/v0/rooms/room_1", true},
		{"DELETE", "/v0/tenants/tenant_1/agents/agent_1", true},
		{"DELETE", "/v0/routines/routine_1", true},
		{"POST", "/v0/routines/routine_1/run", true},
		{"POST", "/v0/rooms/room_1/routines", true},
		{"GET", "/v0/documents/doc_1/mail", true},
		{"POST", "/v0/documents/doc_1/mail", true},
		{"POST", "/v0/documents/doc_1/mail/decline", true},
		{"PUT", "/v0/documents/doc_1/markdown", true},
		{"POST", "/v0/documents/doc_1/versions", true},
		{"GET", "/v0/external-apps/feishu-mail/setup", true},
		{"PUT", "/v0/external-connections/conn_1/auto-reminders", true},
		{"GET", "/v0/library/documents/search", true},
		{"GET", "/v0/tenants/tenant_1/personal-profile", true},
		{"POST", "/v0/tenants/tenant_1/personal-profile/revisions", true},
		{"DELETE", "/v0/tenants/tenant_1/me/meetings/cap_1", true},
		{"GET", "/v0/tenants/tenant_1/messages/search", true},
		{"GET", "/v0/rooms/room_1/history-shares", true},
		{"GET", "/v0/tenants/tenant_1/personal-insights", true},
		{"POST", "/v0/tenants/tenant_1/personal-profile-generations", false},
		{"GET", "/v0/tenants/tenant_1/agents/agent_1/skill-bindings", true},
		{"POST", "/v0/documents/doc_1/collaboration-credentials", false},
		{"POST", "/v0/auth/login", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedExternalConnectionDisconnects(t *testing.T) {
	if !allowed("POST", "/v0/external-connections/conn_1/disconnects") {
		t.Fatal("POST /v0/external-connections/:id/disconnects should be allowed on mobile")
	}
	if allowed("DELETE", "/v0/external-connections/conn_1") {
		t.Fatal("DELETE /v0/external-connections/:id must not be allowed on mobile")
	}
}

func TestAllowedRoutineRunCancel(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"GET", "/v0/routines/rt_1/runs", true},
		{"POST", "/v0/routines/rt_1/runs/run_1/cancel", true},
		{"GET", "/v0/routines/rt_1/runs/run_1/cancel", false},
		{"DELETE", "/v0/routines/rt_1/runs/run_1/cancel", false},
		{"POST", "/v0/routines/rt_1/runs/run_1/cancel/extra", false},
		{"POST", "/v0/routines/../runs/run_1/cancel", false},
		{"POST", "/v0/routines/rt_1/runs/run_1%2fadmin/cancel", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedIMChannels(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"GET", "/v0/channels", true},
		{"PATCH", "/v0/channels/wechat", true},
		{"DELETE", "/v0/channels/wechat", true},
		{"POST", "/v0/channels/wechat/pairings", true},
		{"GET", "/v0/channels/pairings/pair_1", true},
		{"POST", "/v0/channels/pairings/pair_1/verify-code", true},
		{"POST", "/v0/tenants/tenant_1/another-me/channels/wechat", true},
		{"POST", "/v0/channels", false},
		{"DELETE", "/v0/channels/pairings/pair_1", false},
		{"GET", "/v0/tenants/tenant_1/another-me/channels/wechat", false},
		{"GET", "/internal/v1/channels/bindings", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedPersonalPulseV2Routes(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		// Allowed tenant-scoped Personal Pulse v2 Today's Brief routes.
		{"GET", "/v0/tenants/tenant_1/personal-pulse/moments", true},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/moments/feedback", true},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/moments/seen", true},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/curation", true},
		{"PUT", "/v0/tenants/tenant_1/personal-pulse/curation", true},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/ideas", true},
		// Wrong HTTP methods must fail closed.
		{"POST", "/v0/tenants/tenant_1/personal-pulse/moments", false},
		{"DELETE", "/v0/tenants/tenant_1/personal-pulse/moments", false},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/moments/feedback", false},
		{"DELETE", "/v0/tenants/tenant_1/personal-pulse/moments/feedback", false},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/moments/seen", false},
		{"PATCH", "/v0/tenants/tenant_1/personal-pulse/curation", false},
		{"DELETE", "/v0/tenants/tenant_1/personal-pulse/curation", false},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/ideas", false},
		{"DELETE", "/v0/tenants/tenant_1/personal-pulse/ideas", false},
		// Unallowlisted subpaths, destructive mutations, and extra segments stay blocked.
		{"DELETE", "/v0/tenants/tenant_1/personal-pulse/ideas/idea_1", false},
		{"PATCH", "/v0/tenants/tenant_1/personal-pulse/ideas/idea_1", false},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/ideas/distill", false},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/ideas/idea_1/promote", false},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/goals", false},
		{"DELETE", "/v0/tenants/tenant_1/personal-pulse/goals/goal_1", false},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/goals/goal_1/spawn-work-item", false},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/dream-curation-status", false},
		{"GET", "/v0/tenants/tenant_1/personal-pulse/moments/extra", false},
		{"POST", "/v0/tenants/tenant_1/personal-pulse/moments/feedback/extra", false},
		{"PUT", "/v0/tenants/tenant_1/personal-pulse/curation/extra", false},
		// Traversal, encoded delimiters, duplicate/trailing slashes, and control bytes stay blocked.
		{"GET", "/v0/tenants/../personal-pulse/moments", false},
		{"GET", "/v0/tenants/%2e%2e/personal-pulse/moments", false},
		{"POST", "/v0/tenants/ten_1%2fadmin/personal-pulse/moments/feedback", false},
		{"PUT", "/v0/tenants/ten_1%5cadmin/personal-pulse/curation", false},
		{"POST", "/v0/tenants/ten_1/personal-pulse/ideas/", false},
		{"GET", "/v0/tenants//personal-pulse/moments", false},
		{"GET", "/v0/tenants/ten_1/personal-pulse/moments?refresh=true", false},
		{"GET", "/v0/personal-pulse/moments", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}
}

func TestAllowedLocalComputersReadOnlyAndSecretSafe(t *testing.T) {
	for _, tc := range []struct {
		method string
		path   string
		want   bool
	}{
		{"GET", "/v0/tenants/tenant_1/local-computers", true},
		{"POST", "/v0/tenants/tenant_1/local-computers", false},
		{"PUT", "/v0/tenants/tenant_1/local-computers", false},
		{"PATCH", "/v0/tenants/tenant_1/local-computers", false},
		{"DELETE", "/v0/tenants/tenant_1/local-computers", false},
		{"GET", "/v0/tenants/tenant_1/local-computers/comp_1", false},
		{"POST", "/v0/tenants/tenant_1/local-computers/comp_1", false},
		{"PUT", "/v0/tenants/tenant_1/local-computers/comp_1", false},
		{"PATCH", "/v0/tenants/tenant_1/local-computers/comp_1", false},
		{"DELETE", "/v0/tenants/tenant_1/local-computers/comp_1", false},
		{"POST", "/v0/tenants/tenant_1/local-computer-enrollments", false},
		{"GET", "/v0/tenants/tenant_1/local-computers/", false},
		{"GET", "/v0/tenants//local-computers", false},
		{"GET", "/v0/tenants/../local-computers", false},
		{"GET", "/v0/tenants/%2e%2e/local-computers", false},
		{"GET", "/v0/tenants/tenant_1%2fadmin/local-computers", false},
		{"GET", "/v0/tenants/tenant_1%5cadmin/local-computers", false},
		{"GET", "/v0/local-computers", false},
	} {
		if got := allowed(tc.method, tc.path); got != tc.want {
			t.Errorf("allowed(%q, %q) = %v, want %v", tc.method, tc.path, got, tc.want)
		}
	}

	// Verify end-to-end dispatch permits GET and rejects POST/PUT/PATCH/DELETE with 404 before reaching TeamHub.
	var upstreamHits int
	g := newTestGateway(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"items":[]}`))
	}), &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}})
	phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, phoneKey(t))

	for i, tc := range []struct {
		method   string
		path     string
		wantCode int
	}{
		{http.MethodGet, "/v0/tenants/tenant_1/local-computers", http.StatusOK},
		{http.MethodPost, "/v0/tenants/tenant_1/local-computers", http.StatusNotFound},
		{http.MethodPut, "/v0/tenants/tenant_1/local-computers", http.StatusNotFound},
		{http.MethodPatch, "/v0/tenants/tenant_1/local-computers", http.StatusNotFound},
		{http.MethodDelete, "/v0/tenants/tenant_1/local-computers", http.StatusNotFound},
		{http.MethodDelete, "/v0/tenants/tenant_1/local-computers/comp_1", http.StatusNotFound},
	} {
		raw, err := json.Marshal(requestHead{Method: tc.method, Path: tc.path})
		if err != nil {
			t.Fatal(err)
		}
		id := uint32(2*i + 1)
		phone.write(frameRequest, id, raw)
		head, _ := phone.response(id)
		if head.Status != tc.wantCode {
			t.Fatalf("%s %s status=%d, want %d", tc.method, tc.path, head.Status, tc.wantCode)
		}
	}
	if upstreamHits != 1 {
		t.Fatalf("upstreamHits=%d, want 1 (only GET may reach TeamHub)", upstreamHits)
	}

	// Audit the generated OpenAPI LocalComputer response struct to prove no credential,
	// token, secret string, private key, or authorization code field exists anywhere in the payload.
	expectedTopLevel := map[string]bool{
		"computer_id":              true,
		"display_name":             true,
		"status":                   true,
		"upgrade_required":         true,
		"platform":                 true,
		"daemon_version":           true,
		"recommended_version":      true,
		"last_seen_at":             true,
		"active_operations":        true,
		"runtimes":                 true,
		"local_plugins":            true,
		"allow_unverified_plugins": true,
		"workspace_grants":         true,
	}
	lcType := reflect.TypeOf(httpapi.LocalComputer{})
	seenTopLevel := make(map[string]bool, lcType.NumField())
	for i := 0; i < lcType.NumField(); i++ {
		tag := strings.Split(lcType.Field(i).Tag.Get("json"), ",")[0]
		seenTopLevel[tag] = true
		if !expectedTopLevel[tag] {
			t.Errorf("unexpected top-level field %q in httpapi.LocalComputer; audit for sensitive data before exposing to mobile", tag)
		}
	}
	if len(seenTopLevel) != len(expectedTopLevel) {
		t.Errorf("httpapi.LocalComputer field count=%d, want %d", len(seenTopLevel), len(expectedTopLevel))
	}

	forbiddenTokens := []string{
		"token", "secret", "password", "credential", "private_key",
		"authorization_code", "code_verifier", "cookie", "api_key",
	}
	visited := map[reflect.Type]bool{}
	var walk func(rt reflect.Type, path string)
	walk = func(rt reflect.Type, path string) {
		for rt.Kind() == reflect.Pointer || rt.Kind() == reflect.Slice || rt.Kind() == reflect.Array {
			rt = rt.Elem()
		}
		if rt.Kind() != reflect.Struct || visited[rt] {
			return
		}
		visited[rt] = true
		for i := 0; i < rt.NumField(); i++ {
			f := rt.Field(i)
			tag := strings.Split(f.Tag.Get("json"), ",")[0]
			if tag == "" || tag == "-" {
				continue
			}
			ft := f.Type
			for ft.Kind() == reflect.Pointer {
				ft = ft.Elem()
			}
			lowerTag := strings.ToLower(tag)
			// PluginEnvKeySpec.Secret is a boolean metadata flag, never a secret value.
			if ft.Kind() != reflect.Bool {
				for _, bad := range forbiddenTokens {
					if strings.Contains(lowerTag, bad) {
						t.Errorf("sensitive field %s.%s (type %s) found in LocalComputerPage schema", path, tag, f.Type)
					}
				}
			}
			walk(f.Type, path+"."+tag)
		}
	}
	walk(reflect.TypeOf(httpapi.LocalComputerPage{}), "LocalComputerPage")
}
