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
	t.Parallel()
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
		"/v1/voice-companion/meeting-coach/",
		"/v1/voice-companion/voices",
		"/v0/local-arena/battles",
		"/v0/local-arena/scoreboard",
		"/v0/local-arena/self-refine",
		"/v0/lora-forge/",
		"/v0/local-benchmarks/",
		"/compute-mesh",
		"/privacy-router/glossary",
		"/privacy-router/sessions/",
		"/privacy-router/routing/",
		"/privacy-router/savings/",
		"/export-package",
		"/export-bundle",
		"/import-package",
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
	requiredMobileRoutes := []string{
		"GET /v1/voice-companion/briefings/latest",
		"POST /v1/voice-companion/briefings/generate",
		"POST /v1/voice-companion/briefings/:/playback",
		"GET /v1/voice-companion/briefings/:/chapters/:/audio",
		"POST /v1/voice-companion/audio/transcribe",
		"GET /v0/tenants/:/voice-companion/briefing-context",
		"POST /v0/tenants/:/voice-companion/barge-in",
		"GET /v0/tenants/:/studio/snapshot",
		"GET /v0/tenants/:/studio/timelapse",
		"PUT /v0/me/phone/live-activity-grant",
		"DELETE /v0/me/phone/live-activity-grant",
		"POST /v0/tenants/:/quick-ask",
		"GET /v0/tenants/:/local-computers/:/privacy-router",
		"PATCH /v0/tenants/:/local-computers/:/privacy-router/policy",
		"POST /v0/tenants/:/local-computers/:/privacy-router/decisions/:",
		"PUT /v0/rooms/:/archive",
		"GET /v0/local-arena/guard",
		"POST /v0/local-arena/debates",
		"POST /v0/rooms/:/jury-verdicts",
		"POST /v0/tenants/:/documents",
		"POST /v0/documents/:/versions",
		"PATCH /v0/documents/:/draft-title",
		"GET /v0/rooms/:/team-md",
		"GET /v0/tenants/:/personal-wiki/graph",
		"POST /v0/work-items/:/comments",
		"GET /v0/tenants/:/local-computers/:/local-models",
		"GET /v0/tenants/:/local-health/summary",
		"GET /v0/tenants/:/local-computers/:/local-health",
		"POST /v0/tenants/:/local-computers/:/local-health/run",
		"POST /v0/tenants/:/local-computers/:/local-health/apply",
		"POST /v0/tenants/:/local-computers/:/local-health/rollback",
		"POST /v0/tenants/:/local-computers/:/local-health/dismiss",
		"PATCH /v0/tenants/:/local-computers/:/local-health/policy",
		"GET /v0/rooms/:/context-telemetry",
		"GET /v0/tenants/:/usage-summary",
		"POST /v1/rooms/:/runs/:/resume",
		"GET /v1/tenants/:/restart-resume-settings",
		"PUT /v1/tenants/:/restart-resume-settings",
		"GET /v0/routines/:/runs",
		"POST /v0/routines/:/runs/:/cancel",
	}
	for _, required := range requiredMobileRoutes {
		if !allowlisted[required] {
			t.Errorf("required mobile route %s is missing from mobilegateway.Routes()", required)
		}
	}
	excludedDesktopOrWebRoutes := []string{
		"POST /v0/me/desktop/handoff-state",
		"POST /v0/tenants/:/agents/:/export-package",
		"POST /v0/tenants/:/agent-packages/export-bundle",
		"POST /v0/tenants/:/agents/import-package",
		"PUT /v0/tenants/:/local-computers/:/privacy-router/glossary",
		"DELETE /v0/tenants/:/local-computers/:/privacy-router/sessions/:/vault",
		"PATCH /v0/tenants/:/local-computers/:/privacy-router/routing/:",
		"PUT /v0/tenants/:/local-computers/:/privacy-router/savings/reference-model",
		"POST /v0/local-arena/battles",
		"POST /v0/local-arena/battles/:/vote",
		"GET /v0/local-arena/scoreboard",
		"GET /v0/local-arena/self-refine/proposals",
		"POST /v0/local-arena/self-refine/run",
		"GET /v0/lora-forge/overview",
		"GET /v0/local-benchmarks/leaderboard",
		"GET /v0/local-computers/:/compute-mesh",
		"POST /v1/voice-companion/dj/speak",
		"GET /v1/voice-companion/voices",
		"PUT /v1/voice-companion/voices/assignments/:",
		"GET /v1/voice-companion/meeting-coach/state",
		"POST /v1/voice-companion/meeting-coach/mode",
		"POST /v1/voice-companion/meeting-coach/cards/:/pin",
		"POST /v1/tenants/:/restart-resume-shutdown-hint",
	}
	for _, excluded := range excludedDesktopOrWebRoutes {
		if allowlisted[excluded] {
			t.Errorf("desktop/web-only route %s must not be in mobilegateway.Routes()", excluded)
		}
	}
}
