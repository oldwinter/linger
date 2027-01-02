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
	{"GET", "/v0/tenants/:/crew/overview"},
	{"POST", "/v0/tenants/:/crew/diagnose"},
	{"POST", "/v0/tenants/:/crew/diagnose/cancel"},
	{"POST", "/v0/tenants/:/crew/dry-run"},
	{"POST", "/v0/tenants/:/crew/suggestions/:/apply"},
	{"POST", "/v0/tenants/:/crew/suggestions/:/action"},
	{"POST", "/v0/tenants/:/crew/revisions/:/undo"},
	{"GET", "/v0/tenants/:/crew/revisions/:/review"},
	{"POST", "/v0/tenants/:/crew/revisions/:/feedback"},
	{"PATCH", "/v0/tenants/:/crew/preferences"},
	{"POST", "/v0/tenants/:/crew/scenarios/:/dispatch"},
	{"POST", "/v0/tenants/:/crew/observations/:/outcome"},
	{"GET", "/v0/tenants/:/agent-availability"},
	{"GET", "/v0/tenants/:/agents"},
	{"POST", "/v0/tenants/:/agents"},
	{"PATCH", "/v0/tenants/:/agents/:"},
	{"DELETE", "/v0/tenants/:/agents/:"},
	{"PUT", "/v0/tenants/:/agents/:/avatar"},
	{"GET", "/v0/tenants/:/agents/:/avatar-image"},
	{"GET", "/v0/tenants/:/agents/:/skill-bindings"},
	{"PUT", "/v0/tenants/:/agents/:/skill-bindings/:"},
	{"DELETE", "/v0/tenants/:/agents/:/skill-bindings/:"},
	{"POST", "/v0/tenants/:/direct-rooms"},
	{"GET", "/v0/rooms/:"},
	{"PATCH", "/v0/rooms/:"},
	{"DELETE", "/v0/rooms/:"},
	{"PUT", "/v0/rooms/:/archive"},
	{"PUT", "/v0/rooms/:/pin"},
	{"GET", "/v0/rooms/:/pins"},
	{"GET", "/v0/rooms/:/events"},
	{"GET", "/v0/rooms/:/members"},
	{"PUT", "/v0/rooms/:/members/:"},
	{"DELETE", "/v0/rooms/:/members/:"},
	{"PUT", "/v0/rooms/:/participation"},
	{"GET", "/v0/rooms/:/messages"},
	{"GET", "/v0/rooms/:/messages/:"},
	{"GET", "/v0/rooms/:/messages/:/activities"},
	{"POST", "/v0/rooms/:/messages/:/forward"},
	{"POST", "/v0/rooms/:/messages"},
	{"PUT", "/v0/rooms/:/messages/:/pin"},
	{"DELETE", "/v0/rooms/:/messages/:/pin"},
	{"PUT", "/v0/rooms/:/messages/:/reactions/:"},
	{"DELETE", "/v0/rooms/:/messages/:/reactions/:"},
	{"POST", "/v0/rooms/:/messages/:/thread"},
	{"PUT", "/v0/rooms/:/read-state"},
	{"PUT", "/v0/rooms/:/push-mode"},
	{"POST", "/v0/rooms/:/message-attachment-uploads"},
	{"DELETE", "/v0/rooms/:/message-attachment-uploads/:"},
	{"GET", "/v0/rooms/:/browser-takeover"},
	{"POST", "/v0/rooms/:/browser-takeover/:"},
	{"GET", "/v0/rooms/:/run-statuses"},
	{"GET", "/v0/rooms/:/context-telemetry"},
	{"GET", "/v0/rooms/:/runtime-presentation-runs"},
	{"GET", "/v0/rooms/:/runs/:/runtime-presentation-events"},
	{"POST", "/v0/rooms/:/runs/:/cancel"},
	{"POST", "/v0/rooms/:/runs/:/redeliver-unconfirmed-inputs"},
	{"GET", "/v0/rooms/:/runs/:/activities"},
	{"GET", "/v0/rooms/:/documents"},
	{"GET", "/v0/rooms/:/team-md"},
	{"GET", "/v0/rooms/:/history-shares"},
	{"POST", "/v0/rooms/:/history-shares/create"},
	{"DELETE", "/v0/rooms/:/history-shares/:"},
	{"GET", "/v0/rooms/:/voice-sessions"},
	{"GET", "/v0/rooms/:/active-voice-capture"},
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
	{"GET", "/v0/voice-captures/:/questions"},
	{"POST", "/v0/voice-captures/:/questions"},
	{"POST", "/v0/voice-captures/:/questions/:/task"},
	{"POST", "/v0/voice-captures/:/transcript-recovery/retry"},
	{"GET", "/v0/voice-sessions/:/events"},
	{"GET", "/v0/voice-sessions/:/events/stream"},
	{"GET", "/v0/voice-sessions/:/transcript-events"},
	{"DELETE", "/v0/voice-sessions/:"},
	{"GET", "/v0/tenants/:/memory"},
	{"GET", "/v0/tenants/:/memory/:"},
	{"POST", "/v0/tenants/:/documents"},
	{"POST", "/v0/tenants/:/documents/uploads"},
	{"GET", "/v0/documents/:"},
	{"PATCH", "/v0/documents/:"},
	{"DELETE", "/v0/documents/:"},
	{"GET", "/v0/documents/:/downloads"},
	{"GET", "/v0/documents/:/versions"},
	{"POST", "/v0/documents/:/versions"},
	{"PATCH", "/v0/documents/:/draft-title"},
	{"GET", "/v0/documents/:/history"},
	{"POST", "/v0/documents/:/history/:/restore"},
	{"GET", "/v0/documents/:/comment-threads"},
	{"POST", "/v0/documents/:/comment-threads"},
	{"PATCH", "/v0/document-comment-threads/:"},
	{"POST", "/v0/document-comment-threads/:/comments"},
	{"GET", "/v0/document-versions/:"},
	{"GET", "/v0/document-versions/:/content"},
	{"POST", "/v0/document-versions/:/preview-sessions"},
	{"GET", "/v0/document-assets/:/content"},
	{"PUT", "/v0/document-comments/:/reactions/:"},
	{"DELETE", "/v0/document-comments/:/reactions/:"},
	{"GET", "/v0/tenants/:/me/document-tree"},
	{"GET", "/v0/tenants/:/me/shared-document-tree"},
	{"GET", "/v0/tenants/:/personal-wiki"},
	{"GET", "/v0/tenants/:/personal-wiki/documents"},
	{"GET", "/v0/tenants/:/personal-wiki/graph"},
	{"GET", "/v0/tenants/:/personal-wiki/preview"},
	{"POST", "/v0/tenants/:/personal-wiki/refresh"},
	{"GET", "/v0/library/documents"},
	{"PUT", "/v0/me/phone/push-grant"},
	{"DELETE", "/v0/me/phone/push-grant"},
	{"GET", "/v0/me/phone/push-preferences"},
	{"PUT", "/v0/me/phone/push-preferences"},
	// The phone says it is looking at a Room, which holds back its pushes.
	{"POST", "/v0/rooms/:/presence"},
	{"GET", "/v0/mobile/relays"},
	{"POST", "/v0/mobile/relays"},
	{"DELETE", "/v0/mobile/relays/:"},
	{"GET", "/v0/tenants/:/routines"},
	{"GET", "/v0/rooms/:/routines"},
	{"POST", "/v0/rooms/:/routines"},
	{"PATCH", "/v0/routines/:"},
	{"DELETE", "/v0/routines/:"},
	{"POST", "/v0/routines/:/run"},
	{"GET", "/v0/routines/:/runs"},
	{"POST", "/v0/routines/:/runs/:/cancel"},
	{"GET", "/v0/external-apps"},
	{"GET", "/v0/external-connections"},
	{"GET", "/v0/external-connections/:/agent-grants"},
	{"PUT", "/v0/external-connections/:/agent-grants/:"},
	{"PUT", "/v0/external-connections/:/auto-reminders"},
	{"GET", "/v0/external-connections/:"},
	{"POST", "/v0/external-connections"},
	{"POST", "/v0/external-connections/:/reauthorizations"},
	{"POST", "/v0/external-connections/:/status-checks"},
	{"POST", "/v0/external-connections/:/disconnects"},
	{"PUT", "/v0/external-apps/provider-key"},
	{"GET", "/v0/web-search/backends"},
	{"PUT", "/v0/web-search/backends/:/key"},
	{"DELETE", "/v0/web-search/backends/:/key"},
	{"PUT", "/v0/web-search/default"},
	{"DELETE", "/v0/web-search/default"},
	{"PUT", "/v0/web-search/local-search"},
	{"GET", "/v0/web-search/site-authorizations"},
	{"DELETE", "/v0/web-search/site-authorizations/:"},
	// Read-only paired-computer roster (display metadata, status, and redacted
	// inventory only; enrollment, credential exchange, and removal stay blocked).
	{"GET", "/v0/tenants/:/local-computers"},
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
	{"POST", "/v0/work-items/:/archive"},
	{"POST", "/v0/work-items/:/unarchive"},
	{"PUT", "/v0/work-items/:/assignments/:"},
	{"DELETE", "/v0/work-items/:/assignments/:"},
	{"GET", "/v0/work-items/:/comments"},
	{"POST", "/v0/work-items/:/comments"},
	{"PATCH", "/v0/work-items/:/comments/:"},
	{"DELETE", "/v0/work-items/:/comments/:"},
	{"GET", "/v0/work-items/:/timeline"},
	// Native Markdown editing, Feishu Mail setup check, and meeting hiding/regeneration.
	{"PUT", "/v0/documents/:/markdown"},
	{"GET", "/v0/external-apps/feishu-mail/setup"},
	{"DELETE", "/v0/tenants/:/me/meetings/:"},
	{"POST", "/v0/tenants/:/me/meetings/:/summary/regenerate"},
	// Needs You inbox: pending decision cards, waiting work items, and blocked herdr-core terminals.
	{"GET", "/v0/tenants/:/inbox/needs-you"},
	{"POST", "/v0/tenants/:/inbox/needs-you/snooze"},
	{"POST", "/v0/tenants/:/inbox/needs-you/unsnooze"},
	// Mobile client workspace, search, notes, proactive rules, profile, and telemetry.
	{"GET", "/v0/tenants"},
	{"GET", "/v0/tenants/:"},
	{"GET", "/v0/tenants/:/sidebar-organization"},
	{"PUT", "/v0/tenants/:/sidebar-organization"},
	{"GET", "/v0/tenants/:/actors"},
	{"GET", "/v0/tenants/:/skill-manifests"},
	{"GET", "/v0/tenants/:/skill-manifests/:/versions/:/content"},
	{"GET", "/v0/tenants/:/me/pocket-notes"},
	{"PUT", "/v0/tenants/:/me/pocket-notes/today"},
	{"DELETE", "/v0/tenants/:/me/pocket-notes/:"},
	{"GET", "/v0/tenants/:/me/proactive-rules"},
	{"PATCH", "/v0/tenants/:/me/proactive-rules/:"},
	{"DELETE", "/v0/tenants/:/me/proactive-rules/:"},
	{"PUT", "/v0/tenants/:/me/proactive-rules/:/pin"},
	{"PUT", "/v0/tenants/:/me/proactive-rules/:/mandate"},
	{"POST", "/v0/tenants/:/me/proactive-rules/:/promotion"},
	{"GET", "/v0/tenants/:/account-profile"},
	{"PATCH", "/v0/tenants/:/account-profile"},
	{"GET", "/v0/tenants/:/personal-profile"},
	{"POST", "/v0/tenants/:/personal-profile/revisions"},
	{"GET", "/v0/tenants/:/personal-insights"},
	{"DELETE", "/v0/tenants/:/personal-insights/:"},
	{"GET", "/v0/tenants/:/messages/search"},
	{"GET", "/v0/library/documents/search"},
	{"GET", "/v0/documents/:/mail"},
	{"POST", "/v0/documents/:/mail"},
	{"POST", "/v0/documents/:/mail/decline"},
	{"GET", "/v0/tenants/:/local-computers/:/local-models"},
	{"POST", "/v0/tenants/:/local-computers/:/local-models"},
	{"POST", "/v0/tenants/:/local-computers/:/local-models/:/actions"},
	{"GET", "/v0/tenants/:/local-computers/:/local-speech"},
	{"POST", "/v0/tenants/:/local-computers/:/local-speech"},
	{"POST", "/v0/tenants/:/local-computers/:/local-speech/actions"},
	{"GET", "/v0/tenants/:/local-computers/:/model-source"},
	{"POST", "/v0/tenants/:/local-computers/:/model-source"},
	{"POST", "/v0/tenants/:/local-computers/:/model-source/test"},
	{"POST", "/v0/tenants/:/local-computers/:/model-source/models"},
	{"GET", "/v0/tenants/:/local-computers/:/permissions"},
	{"POST", "/v0/tenants/:/local-computers/:/permissions"},
	{"GET", "/v0/tenants/:/local-computers/:/app-grants"},
	{"DELETE", "/v0/tenants/:/local-computers/:/app-grants/:"},
	{"GET", "/v0/tenants/:/local-computers/:/browser-connection"},
	{"PUT", "/v0/tenants/:/local-computers/:/browser-connection"},
	{"DELETE", "/v0/tenants/:/local-computers/:/browser-connection"},
	{"POST", "/v0/tenants/:/local-computers/:/browser-connection/pairing"},
	{"DELETE", "/v0/tenants/:/local-computers/:/browser-connection/pairing"},
	{"POST", "/v0/tenants/:/local-computers/:/skill-scans"},
	{"GET", "/v0/tenants/:/local-computers/:/system-telemetry"},
	{"GET", "/v0/tenants/:/local-computers/:/system-telemetry/stream"},
	{"GET", "/v0/tenants/:/usage-summary"},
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
	{"POST", "/v0/tenants/:/pinned-widgets/:/briefing"},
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
	// LingerX Helpers: purpose overview, reversible archive/restore, goal completion, knowledge sources, selective handoffs, and intake.
	{"GET", "/v0/tenants/:/agents/:/archive-preview"},
	{"POST", "/v0/tenants/:/agents/:/archive"},
	{"POST", "/v0/tenants/:/agents/:/restore"},
	{"GET", "/v0/tenants/:/agents/:/helper-overview"},
	{"POST", "/v0/tenants/:/agents/:/goals/:/complete"},
	{"GET", "/v0/tenants/:/agents/:/knowledge-sources"},
	{"POST", "/v0/tenants/:/agents/:/knowledge-sources"},
	{"DELETE", "/v0/tenants/:/agents/:/knowledge-sources/:"},
	{"POST", "/v0/tenants/:/agents/:/handoffs/preview"},
	{"POST", "/v0/tenants/:/agents/:/handoffs"},
	{"GET", "/v0/tenants/:/agents/:/handoffs"},
	{"POST", "/v0/tenants/:/helpers/intake-plan"},
	{"POST", "/v0/tenants/:/helpers/from-conversation"},
	// Local Model Health Checkup & Tuning: tenant summary, overview, run, apply, rollback, dismiss, and policy.
	{"GET", "/v0/tenants/:/local-health/summary"},
	{"GET", "/v0/tenants/:/local-computers/:/local-health"},
	{"POST", "/v0/tenants/:/local-computers/:/local-health/run"},
	{"POST", "/v0/tenants/:/local-computers/:/local-health/apply"},
	{"POST", "/v0/tenants/:/local-computers/:/local-health/rollback"},
	{"POST", "/v0/tenants/:/local-computers/:/local-health/dismiss"},
	{"PATCH", "/v0/tenants/:/local-computers/:/local-health/policy"},
	// L2 Restart-Resume Recovery: manual Run resume and synced per-Tenant recovery settings (shutdown-hint stays Desktop-only).
	{"POST", "/v1/rooms/:/runs/:/resume"},
	{"GET", "/v1/tenants/:/restart-resume-settings"},
	{"PUT", "/v1/tenants/:/restart-resume-settings"},
	// External IM channels: listing, WeChat QR pairing lifecycle, toggle/disconnect,
	// and opening the paired Another Me channel room.
	{"GET", "/v0/channels"},
	{"PATCH", "/v0/channels/:"},
	{"DELETE", "/v0/channels/:"},
	{"POST", "/v0/channels/:/pairings"},
	{"GET", "/v0/channels/pairings/:"},
	{"POST", "/v0/channels/pairings/:/verify-code"},
	{"POST", "/v0/tenants/:/another-me/channels/:"},
	// Personal Pulse v2 Today's Brief: moments stream, feedback/undo, read watermark,
	// brief preferences (curation), and quick idea capture.
	{"GET", "/v0/tenants/:/personal-pulse/moments"},
	{"POST", "/v0/tenants/:/personal-pulse/moments/feedback"},
	{"POST", "/v0/tenants/:/personal-pulse/moments/seen"},
	{"GET", "/v0/tenants/:/personal-pulse/curation"},
	{"PUT", "/v0/tenants/:/personal-pulse/curation"},
	{"POST", "/v0/tenants/:/personal-pulse/ideas"},
	// Personal Vocabulary, read-only Wiki suggestions, and decoupled voice languages.
	// PATCH is strictly field-allowlisted in voice_settings_guard.go (only
	// custom_vocabulary, spoken_languages, summary_output_language); PUT remains blocked.
	{"GET", "/v0/tenants/:/voice-settings"},
	{"PATCH", "/v0/tenants/:/voice-settings"},
	{"GET", "/v0/tenants/:/voice-settings/vocabulary/wiki-suggestions"},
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
