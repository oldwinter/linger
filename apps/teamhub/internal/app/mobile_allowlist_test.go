package app

import (
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
)

// Every Mobile API entry must name a real public operation, so a typo cannot
// silently leave a phone without a route, and no entry may reach a route a
// phone must never call.
func TestMobileAllowlistNamesPublicOperations(t *testing.T) {
	public := map[string]bool{}
	for _, route := range (&App{}).publicRoutes() {
		segments := strings.Split(strings.Trim(route.path, "/"), "/")
		for i, segment := range segments {
			if strings.HasPrefix(segment, ":") {
				segments[i] = ":"
			}
		}
		public[route.method+" /"+strings.Join(segments, "/")] = true
	}
	forbidden := []string{
		"/v0/auth/",
		"/v0/account/",
		"/v0/local/",
		"/v0/agent-runtime/",
		"/api/",
		"/internal/",
		"/v0/me/phone-pairings",
		"/v0/me/phones",
		"/v0/me/desktop/handoff-state",
		"/v0/voice-provider-keys",
		"/v1/voice-companion/dj/",
		"/collaboration-credentials",
		"/local-computer-enrollments",
	}
	allowlisted := map[string]bool{}
	for _, route := range mobilegateway.Routes() {
		allowlisted[route.Method+" "+route.Pattern] = true
		if !public[route.Method+" "+route.Pattern] {
			t.Errorf("%s %s is not a teamhub-public operation", route.Method, route.Pattern)
		}
		for _, prefix := range forbidden {
			if strings.Contains(route.Pattern, prefix) {
				t.Errorf("%s %s reaches a route a phone must never call (%s)", route.Method, route.Pattern, prefix)
			}
		}
	}
	requiredTop3Routes := []string{
		"GET /v1/voice-companion/briefings/latest",
		"POST /v1/voice-companion/briefings/generate",
		"POST /v1/voice-companion/briefings/:/playback",
		"GET /v1/voice-companion/briefings/:/chapters/:/audio",
		"POST /v1/voice-companion/audio/transcribe",
		"GET /v0/tenants/:/voice-companion/briefing-context",
		"POST /v0/tenants/:/voice-companion/barge-in",
		"GET /v0/tenants/:/studio/snapshot",
		"PUT /v0/me/phone/live-activity-grant",
		"DELETE /v0/me/phone/live-activity-grant",
		"POST /v0/tenants/:/quick-ask",
	}
	for _, required := range requiredTop3Routes {
		if !allowlisted[required] {
			t.Errorf("required Top 3 mobile route %s is missing from mobilegateway.Routes()", required)
		}
	}
	excludedDesktopOrWebRoutes := []string{
		"POST /v0/me/desktop/handoff-state",
		"POST /v1/voice-companion/dj/speak",
		"GET /v0/tenants/:/studio/timelapse",
	}
	for _, excluded := range excludedDesktopOrWebRoutes {
		if allowlisted[excluded] {
			t.Errorf("desktop/web-only route %s must not be in mobilegateway.Routes()", excluded)
		}
	}
}
