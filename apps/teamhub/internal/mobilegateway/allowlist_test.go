package mobilegateway

import "testing"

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
		{"POST", "/v0/tenants/tenant_1/inbox/needs-you/snooze"},
		{"POST", "/v0/tenants/tenant_1/inbox/needs-you/unsnooze"},
		{"POST", "/v0/decisions/dec_1"},
		{"GET", "/v0/tenants"},
		{"GET", "/v0/tenants/tenant_1/room-activity"},
		// Top 3 mobile routes (/v1/voice-companion/* and /v0/*).
		{"GET", "/v1/voice-companion/briefings/latest"},
		{"POST", "/v1/voice-companion/briefings/generate"},
		{"POST", "/v1/voice-companion/briefings/brief_1/playback"},
		{"GET", "/v1/voice-companion/briefings/brief_1/chapters/0/audio"},
		{"POST", "/v1/voice-companion/audio/transcribe"},
		{"GET", "/v0/tenants/tenant_1/voice-companion/briefing-context"},
		{"POST", "/v0/tenants/tenant_1/voice-companion/barge-in"},
		{"GET", "/v0/tenants/tenant_1/studio/snapshot"},
		{"PUT", "/v0/me/phone/live-activity-grant"},
		{"DELETE", "/v0/me/phone/live-activity-grant"},
		{"POST", "/v0/tenants/tenant_1/quick-ask"},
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
		{"POST", "/v0/me/phone-pairings"},
		{"GET", "/v0/me/phones"},
		{"DELETE", "/v0/me/phones/phone_1"},
		{"POST", "/v0/local/session"},
		{"GET", "/internal/health"},
		{"GET", "/api/v1/computers/comp_1/herdr-core/status"},
		{"POST", "/v0/me/desktop/handoff-state"},
		{"POST", "/v1/voice-companion/dj/speak"},
		{"GET", "/v1/voice-companion/voices"},
		{"DELETE", "/v1/voice-companion/briefings/brief_1/chapters/0/audio"},
		{"GET", "/v0/tenants/tenant_1/studio/timelapse"},
	}
	for _, tc := range deniedCases {
		if allowed(tc.method, tc.path) {
			t.Errorf("expected %s %s to be blocked", tc.method, tc.path)
		}
	}
}
