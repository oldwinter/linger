package mobilegateway

import (
	"regexp"
	"strings"
)

// forbiddenGatewayRawPathEncodings blocks percent-encoded traversal, delimiter,
// and ASCII control bytes before path matching, aligned with Desktop
// companion/gateway.ts.
var forbiddenGatewayRawPathEncodings = regexp.MustCompile(`(?i)(?:%2e|%2f|%5c|%3f|%23|%0[0-9a-f]|%1[0-9a-f]|%7f)`)

// mobileRoutes is the Mobile API: every TeamHub route a phone may call. A
// pattern segment ":" matches one path segment. Anything else answers 404
// inside the Gateway, so sign-in, password, logout, local identity, Computer
// enrollment, Agent Runtime, internal and Agent API routes are unreachable
// from a phone.
var mobileRoutes = []struct {
	method  string
	pattern string
}{
	{"GET", "/v0/me"},
	{"GET", "/v0/session"},
	{"GET", "/v0/events"},
	{"GET", "/v0/tenants/:/rooms"},
	{"GET", "/v0/tenants/:/room-activity"},
	{"POST", "/v0/tenants/:/rooms"},
	{"GET", "/v0/tenants/:/another-me"},
	{"GET", "/v0/tenants/:/agent-availability"},
	{"GET", "/v0/tenants/:/agents"},
	{"PUT", "/v0/tenants/:/agents/:/avatar"},
	{"GET", "/v0/tenants/:/agents/:/avatar-image"},
	{"GET", "/v0/rooms/:"},
	{"GET", "/v0/rooms/:/events"},
	{"GET", "/v0/rooms/:/members"},
	{"PUT", "/v0/rooms/:/members/:"},
	{"GET", "/v0/rooms/:/messages"},
	{"GET", "/v0/rooms/:/messages/:"},
	{"POST", "/v0/rooms/:/messages"},
	{"PUT", "/v0/rooms/:/read-state"},
	// Swiping a chat in the drawer pins it or deletes it, as the desktop's
	// row menu does; TeamHub checks who may delete.
	{"PUT", "/v0/rooms/:/pin"},
	{"DELETE", "/v0/rooms/:"},
	{"POST", "/v0/rooms/:/message-attachment-uploads"},
	{"DELETE", "/v0/rooms/:/message-attachment-uploads/:"},
	{"GET", "/v0/rooms/:/run-statuses"},
	{"GET", "/v0/rooms/:/runtime-presentation-runs"},
	{"GET", "/v0/rooms/:/runs/:/runtime-presentation-events"},
	{"POST", "/v0/rooms/:/runs/:/cancel"},
	{"GET", "/v0/rooms/:/runs/:/activities"},
	{"POST", "/v0/decisions/:"},
	{"GET", "/v0/decisions/:/screenshot"},
	{"GET", "/v0/tenants/:/voice-media-policy"},
	{"POST", "/v0/rooms/:/voice-sessions"},
	{"GET", "/v0/voice-sessions/:"},
	{"POST", "/v0/voice-sessions/:/connection-credentials"},
	{"POST", "/v0/voice-sessions/:/dictation-commit"},
	{"POST", "/v0/voice-sessions/:/captures"},
	{"POST", "/v0/voice-captures/:/stop"},
	{"GET", "/v0/voice-captures/:"},
	{"GET", "/v0/voice-sessions/:/events"},
	{"GET", "/v0/voice-sessions/:/events/stream"},
	{"GET", "/v0/voice-sessions/:/transcript-events"},
	{"DELETE", "/v0/voice-sessions/:"},
	{"GET", "/v0/tenants/:/memory"},
	{"GET", "/v0/tenants/:/memory/:"},
	{"GET", "/v0/documents/:"},
	{"GET", "/v0/documents/:/downloads"},
	{"GET", "/v0/document-versions/:"},
	{"GET", "/v0/document-versions/:/content"},
	{"GET", "/v0/document-assets/:/content"},
	{"GET", "/v0/tenants/:/personal-wiki/documents"},
	{"GET", "/v0/library/documents"},
	{"PUT", "/v0/me/phone/push-grant"},
	{"DELETE", "/v0/me/phone/push-grant"},
	{"PUT", "/v0/me/phone/push-preferences"},
	// The phone says it is looking at a Room, which holds back its pushes.
	{"POST", "/v0/rooms/:/presence"},
	{"GET", "/v0/mobile/relays"},
	{"GET", "/v0/rooms/:/routines"},
	{"GET", "/v0/external-apps"},
	{"GET", "/v0/external-connections"},
	{"GET", "/v0/external-connections/:/agent-grants"},
	{"PUT", "/v0/external-connections/:/agent-grants/:"},
	{"GET", "/v0/tenants/:/local-computers"},
	{"POST", "/v0/tenants/:/agents"},
	{"PATCH", "/v0/tenants/:/agents/:"},
	{"DELETE", "/v0/tenants/:/agents/:"},
	{"PUT", "/v0/tenants/:/agents/:/avatar"},
	{"POST", "/v0/tenants/:/direct-rooms"},
	{"PATCH", "/v0/routines/:"},
	// Decision cards answered on the phone: a connection_auth or AnotherMe
	// apps card starts or resumes a Connection and checks its OAuth; a
	// provider_key or search_key card saves the key it asks for.
	{"GET", "/v0/external-connections/:"},
	{"POST", "/v0/external-connections"},
	{"POST", "/v0/external-connections/:/reauthorizations"},
	{"POST", "/v0/external-connections/:/status-checks"},
	{"POST", "/v0/external-connections/:/disconnects"},
	{"PUT", "/v0/external-apps/provider-key"},
	{"GET", "/v0/web-search/backends"},
	{"PUT", "/v0/web-search/backends/:/key"},
	{"POST", "/v0/mobile/relays"},
	{"DELETE", "/v0/mobile/relays/:"},
	// Tasks and Work Items: in-chat background tasks, task execution and
	// conversation, and the personal Tasks list, detail and comments.
	{"GET", "/v0/rooms/:/background-tasks"},
	{"POST", "/v0/rooms/:/background-tasks/:/cancel"},
	{"GET", "/v0/tasks/:/execution"},
	{"GET", "/v0/tasks/:/conversation"},
	{"GET", "/v0/tasks/:/runtime-presentation-runs"},
	{"GET", "/v0/tenants/:/work-items"},
	{"POST", "/v0/tenants/:/work-items"},
	{"GET", "/v0/work-items/:"},
	{"PATCH", "/v0/work-items/:"},
	{"POST", "/v0/work-items/:/transitions"},
	{"GET", "/v0/work-items/:/comments"},
	{"POST", "/v0/work-items/:/comments"},
	// Needs You inbox: pending decision cards, waiting work items, and blocked herdr-core terminals.
	{"GET", "/v0/tenants/:/inbox/needs-you"},
	{"POST", "/v0/tenants/:/inbox/needs-you/snooze"},
	{"POST", "/v0/tenants/:/inbox/needs-you/unsnooze"},
	// Mobile client workspace, search, room interactions, notes, routines, and telemetry.
	{"GET", "/v0/tenants"},
	{"GET", "/v0/tenants/:"},
	{"GET", "/v0/tenants/:/room-activity"},
	{"GET", "/v0/tenants/:/sidebar-organization"},
	{"PUT", "/v0/tenants/:/sidebar-organization"},
	{"POST", "/v0/tenants/:/rooms"},
	{"PATCH", "/v0/rooms/:"},
	{"PUT", "/v0/rooms/:/archive"},
	{"PUT", "/v0/rooms/:/pin"},
	{"GET", "/v0/rooms/:/pins"},
	{"PUT", "/v0/rooms/:/messages/:/pin"},
	{"DELETE", "/v0/rooms/:/messages/:/pin"},
	{"PUT", "/v0/rooms/:/messages/:/reactions/:"},
	{"DELETE", "/v0/rooms/:/messages/:/reactions/:"},
	{"POST", "/v0/rooms/:/messages/:/thread"},
	{"POST", "/v0/rooms/:/routines"},
	{"DELETE", "/v0/routines/:"},
	{"POST", "/v0/routines/:/run"},
	{"GET", "/v0/tenants/:/actors"},
	{"GET", "/v0/tenants/:/skill-manifests"},
	{"GET", "/v0/tenants/:/skill-manifests/:/versions/:/content"},
	{"GET", "/v0/tenants/:/me/pocket-notes"},
	{"PUT", "/v0/tenants/:/me/pocket-notes/today"},
	{"DELETE", "/v0/tenants/:/me/pocket-notes/:"},
	{"GET", "/v0/tenants/:/me/proactive-rules"},
	{"GET", "/v0/tenants/:/account-profile"},
	{"PATCH", "/v0/tenants/:/account-profile"},
	{"GET", "/v0/tenants/:/personal-profile"},
	{"GET", "/v0/tenants/:/personal-insights"},
	{"GET", "/v0/tenants/:/personal-wiki"},
	{"GET", "/v0/tenants/:/messages/search"},
	{"GET", "/v0/library/documents/search"},
	{"GET", "/v0/documents/:/mail"},
	{"POST", "/v0/documents/:/mail"},
	{"POST", "/v0/documents/:/mail/decline"},
	{"GET", "/v0/tenants/:/local-computers/:/local-models"},
	{"GET", "/v0/tenants/:/local-computers/:/model-source"},
	{"GET", "/v0/tenants/:/local-computers/:/system-telemetry"},
	// Top 3 experiences: Pocket Handoff, Bot FM commute briefings, and Live Studio snapshot.
	{"GET", "/v1/voice-companion/briefings/latest"},
	{"POST", "/v1/voice-companion/briefings/generate"},
	{"POST", "/v1/voice-companion/briefings/:/playback"},
	{"GET", "/v1/voice-companion/briefings/:/chapters/:/audio"},
	{"POST", "/v1/voice-companion/audio/transcribe"},
	{"GET", "/v0/tenants/:/voice-companion/briefing-context"},
	{"POST", "/v0/tenants/:/voice-companion/barge-in"},
	{"GET", "/v0/tenants/:/studio/snapshot"},
	{"GET", "/v0/tenants/:/studio/timelapse"},
	{"PUT", "/v0/me/phone/live-activity-grant"},
	{"DELETE", "/v0/me/phone/live-activity-grant"},
	{"POST", "/v0/tenants/:/quick-ask"},
	// Privacy Airlock mobile overview, policy toggle, and pending gate decisions.
	{"GET", "/v0/tenants/:/local-computers/:/privacy-router"},
	{"PATCH", "/v0/tenants/:/local-computers/:/privacy-router/policy"},
	{"POST", "/v0/tenants/:/local-computers/:/privacy-router/decisions/:"},
	// Personal Pinned Live Cards synced between Web, Desktop, and Mobile companion.
	{"GET", "/v0/tenants/:/pinned-widgets"},
	{"POST", "/v0/tenants/:/pinned-widgets"},
	{"PATCH", "/v0/tenants/:/pinned-widgets/:"},
	{"DELETE", "/v0/tenants/:/pinned-widgets/:"},
	// Stateless 3-turn Agent package blind-box trial (export/import remain blocked on mobile).
	{"POST", "/v0/tenants/:/agents/package-preview-chat"},
	// Personal Life Waste Alchemy (#05 light): monthly stubs, single slow flashback, and 14-day undercurrent actions.
	{"GET", "/v0/tenants/:/life-alchemy/overview"},
	{"POST", "/v0/tenants/:/life-alchemy/tickets/generate"},
	{"PATCH", "/v0/tenants/:/life-alchemy/tickets/:"},
	{"POST", "/v0/tenants/:/life-alchemy/flashback/action"},
	{"POST", "/v0/tenants/:/life-alchemy/undercurrents/:/action"},
	// Local Jury 24 GB guard, debate orchestration (sync + SSE stream), and single-card room verdict post.
	{"GET", "/v0/local-arena/guard"},
	{"POST", "/v0/local-arena/debates"},
	{"POST", "/v0/local-arena/debates/stream"},
	{"POST", "/v0/rooms/:/jury-verdicts"},
}

func hasUnsafeGatewayPath(path string) bool {
	if path == "" || !strings.HasPrefix(path, "/") || strings.HasSuffix(path, "/") || strings.Contains(path, "//") {
		return true
	}
	if forbiddenGatewayRawPathEncodings.MatchString(path) {
		return true
	}
	for i := 0; i < len(path); i++ {
		ch := path[i]
		if ch <= 0x20 || ch == 0x7f || ch == '\\' || ch == '?' || ch == '#' {
			return true
		}
	}
	return false
}

func allowed(method, path string) bool {
	if hasUnsafeGatewayPath(path) {
		return false
	}
	segments := strings.Split(strings.TrimPrefix(path, "/"), "/")
	for _, seg := range segments {
		if seg == "" || seg == "." || seg == ".." || strings.Contains(seg, "..") {
			return false
		}
	}
	for _, route := range mobileRoutes {
		if route.method != method {
			continue
		}
		pattern := strings.Split(strings.Trim(route.pattern, "/"), "/")
		if len(pattern) != len(segments) {
			continue
		}
		matched := true
		for i, part := range pattern {
			if part == ":" {
				if segments[i] == "" {
					matched = false
					break
				}
				continue
			}
			if part != segments[i] {
				matched = false
				break
			}
		}
		if matched {
			return true
		}
	}
	return false
}

// Route is one Mobile API operation: an HTTP method and a path pattern whose
// ":" segments match any single segment.
type Route struct {
	Method  string
	Pattern string
}

// Routes lists the Mobile API, so TeamHub can check that every entry is a
// real public operation.
func Routes() []Route {
	out := make([]Route, 0, len(mobileRoutes))
	for _, route := range mobileRoutes {
		out = append(out, Route{Method: route.method, Pattern: route.pattern})
	}
	return out
}
