package i18n

import (
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/oldwinter/linger/mobile/internal/config"
)

// ThemeOptionLabel returns the localized display name for a ThemePreference.
func ThemeOptionLabel(pref config.ThemePreference) string {
	switch config.NormalizeThemePreference(string(pref)) {
	case config.ThemeLight:
		return T("theme.light")
	case config.ThemeDark:
		return T("theme.dark")
	default:
		return T("theme.system")
	}
}

// ThemePillLabel returns the ultra-concise localized pill label for a ThemePreference.
func ThemePillLabel(pref config.ThemePreference) string {
	switch config.NormalizeThemePreference(string(pref)) {
	case config.ThemeLight:
		return T("theme.pill_light")
	case config.ThemeDark:
		return T("theme.pill_dark")
	default:
		return T("theme.pill_auto")
	}
}

// LanguageOptionLabel returns the localized display name (with autonym) for a LanguagePreference.
func LanguageOptionLabel(pref config.LanguagePreference) string {
	switch config.NormalizeLanguagePreference(string(pref)) {
	case config.LanguageEN:
		return T("lang.en")
	case config.LanguageZhHans:
		return T("lang.zh_hans")
	default:
		return T("lang.system")
	}
}

// LanguagePillLabel returns the compact localized pill label for Connect Hub quick controls.
func LanguagePillLabel(pref config.LanguagePreference) string {
	switch config.NormalizeLanguagePreference(string(pref)) {
	case config.LanguageEN:
		return T("lang.pill_en")
	case config.LanguageZhHans:
		return T("lang.pill_zh")
	default:
		return T("lang.pill_auto")
	}
}

// ConnectionProtocolBadge returns the localized transport badge ("TLS Pinned", "HTTPS", "Plain HTTP").
func ConnectionProtocolBadge(tlsPinned, tls bool) string {
	if tlsPinned {
		return T("conn.badge.tls_pinned")
	}
	if !tls {
		return T("conn.badge.plain_http")
	}
	return T("conn.badge.https")
}

// DocStatusLabel translates document lifecycle status codes without reusing active-run wording.
func DocStatusLabel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "active":
		return T("status.doc_active")
	default:
		return StatusLabel(raw)
	}
}

// SSEStatusLabel returns the localized label for an SSE connection phase.
func SSEStatusLabel(phase string) string {
	switch strings.ToLower(strings.TrimSpace(phase)) {
	case "connected":
		return T("status.connected")
	case "connecting":
		return T("status.connecting")
	case "reconnecting":
		return T("status.reconnecting")
	case "paused":
		return T("status.paused")
	case "expired":
		return T("status.expired")
	case "disconnected", "":
		return T("status.disconnected")
	default:
		return phase
	}
}

// StatusLabel translates common status codes across Rooms, Agents, Runs, Models, and Integrations.
func StatusLabel(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "ready":
		return T("status.ready")
	case "active":
		return T("status.active")
	case "working":
		return T("status.working")
	case "thinking":
		return T("status.thinking")
	case "running":
		return T("status.running")
	case "busy":
		return T("status.busy")
	case "blocked":
		return T("status.blocked")
	case "online":
		return T("status.online")
	case "offline":
		return T("status.offline")
	case "unavailable":
		return T("status.unavailable")
	case "error":
		return T("status.error")
	case "connected":
		return T("status.connected")
	case "disconnected":
		return T("status.disconnected")
	case "connecting":
		return T("status.connecting")
	case "reconnecting":
		return T("status.reconnecting")
	case "paused":
		return T("status.paused")
	case "expired":
		return T("status.expired")
	case "completed":
		return T("status.completed")
	case "succeeded":
		return T("status.succeeded")
	case "aborted":
		return T("status.aborted")
	case "stopped":
		return T("status.stopped")
	case "failed":
		return T("status.failed")
	case "pending":
		return T("status.pending")
	case "waiting":
		return T("status.waiting")
	case "waiting_for_approval":
		return T("live.bg_tasks.waiting_approval")
	case "requested":
		return T("status.requested")
	case "approved":
		return T("status.approved")
	case "denied":
		return T("status.denied")
	case "answered":
		return T("status.answered")
	case "consumed":
		return T("status.consumed")
	case "configured":
		return T("status.configured")
	case "granted":
		return T("status.granted")
	case "executing":
		return T("status.executing")
	case "authorizing":
		return T("status.authorizing")
	case "skipped":
		return T("status.skipped")
	case "done":
		return T("status.done")
	case "sent":
		return T("status.sent")
	case "declined":
		return T("status.declined")
	case "sending":
		return T("status.sending")
	case "draft":
		return T("status.draft")
	case "loaded":
		return T("status.loaded")
	case "loading":
		return T("status.loading")
	case "loading_local_model":
		return T("status.loading_local_model")
	case "downloading":
		return T("status.downloading")
	case "idle":
		return T("status.idle")
	case "absent":
		return T("status.absent")
	case "inactive":
		return T("status.inactive")
	case "revoked":
		return T("status.revoked")
	case "available":
		return T("status.available")
	case "needs_key":
		return T("status.needs_key")
	case "saved":
		return T("status.saved")
	case "environment":
		return T("status.environment")
	case "missing":
		return T("status.missing")
	case "not_required":
		return T("status.not_required")
	case "uninitialized":
		return T("status.uninitialized")
	case "open":
		return T("work.state.open")
	case "in_progress":
		return T("work.state.in_progress")
	case "resolved":
		return T("work.state.resolved")
	case "archived":
		return T("work.state.archived")
	case "recorded", "recording":
		return T("status.recording")
	case "needed":
		return T("status.needed")
	case "scanned":
		return T("status.scanned")
	case "enabled":
		return T("status.enabled")
	case "none":
		return T("common.none")
	case "isolated":
		return T("status.isolated")
	case "not_connected":
		return T("status.not_connected")
	case "token_invalid":
		return T("status.token_invalid")
	case "browser_unavailable":
		return T("status.browser_unavailable")
	case "extension_unavailable":
		return T("status.extension_unavailable")
	case "unsupported":
		return T("status.unsupported")
	default:
		return raw
	}
}

// DecisionKindLabel returns the localized category label for any of the 14 decision card kinds.
func DecisionKindLabel(kind string) string {
	switch kind {
	case "runtime_permission":
		return T("decision.kind.runtime_permission")
	case "connector_write":
		return T("decision.kind.connector_write")
	case "question":
		return T("decision.kind.question")
	case "agent_change":
		return T("decision.kind.agent_change")
	case "room_creation":
		return T("decision.kind.room_creation")
	case "connection_auth":
		return T("decision.kind.connection_auth")
	case "provider_key":
		return T("decision.kind.provider_key")
	case "search_key":
		return T("decision.kind.search_key")
	case "browser_connection":
		return T("decision.kind.browser_connection")
	case "computer_permission":
		return T("decision.kind.computer_permission")
	case "profile_setup_apps":
		return T("decision.kind.profile_setup_apps")
	case "profile_setup_sources":
		return T("decision.kind.profile_setup_sources")
	case "external_access_request":
		return T("decision.kind.external_access_request")
	case "cli_action_confirmation":
		return T("decision.kind.cli_action_confirmation")
	default:
		return kind
	}
}

// ExternalProviderLabel returns the localized display name for an external channel provider.
func ExternalProviderLabel(provider string) string {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "slack":
		return T("decision.external_access.provider_slack")
	case "github":
		return T("decision.external_access.provider_github")
	case "linear":
		return T("decision.external_access.provider_linear")
	default:
		return strings.TrimSpace(provider)
	}
}

// WorkStateLabel returns the localized Work Item state label.
func WorkStateLabel(state string) string {
	switch strings.ToLower(strings.TrimSpace(state)) {
	case "in_progress":
		return T("work.state.in_progress")
	case "waiting":
		return T("work.state.waiting")
	case "resolved":
		return T("work.state.resolved")
	case "archived":
		return T("work.state.archived")
	case "open":
		return T("work.state.open")
	default:
		return state
	}
}

// WorkPriorityLabel returns the localized Work Item priority label.
func WorkPriorityLabel(prio string) string {
	switch strings.ToLower(strings.TrimSpace(prio)) {
	case "low":
		return T("work.priority.low")
	case "medium":
		return T("work.priority.medium")
	case "high":
		return T("work.priority.high")
	case "urgent":
		return T("work.priority.urgent")
	default:
		return prio
	}
}

// WorkKindLabel returns the localized Work Item kind label ("Issue" / "Task").
func WorkKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "task":
		return T("work.kind.task")
	case "issue":
		return T("work.kind.issue")
	default:
		return kind
	}
}

// ModelSourceLabel returns the localized Model Source name.
func ModelSourceLabel(src string) string {
	switch strings.ToLower(strings.TrimSpace(src)) {
	case "local":
		return T("live.compute.source_local")
	case "subscription":
		return T("live.compute.source_subscription")
	case "byok":
		return T("live.compute.source_byok")
	default:
		return src
	}
}

// HarnessLabel returns the display name of an Agent/Model runtime harness.
func HarnessLabel(h string) string {
	switch strings.ToLower(strings.TrimSpace(h)) {
	case "pi":
		return T("live.compute.harness_pi")
	case "claude":
		return T("live.compute.harness_claude")
	case "codex":
		return T("live.compute.harness_codex")
	default:
		return h
	}
}

// ActorRoleLabel translates actor types and room member roles.
func ActorRoleLabel(role string) string {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "owner":
		return T("role.owner")
	case "member":
		return T("role.member")
	case "agent":
		return T("role.agent")
	case "human":
		return T("role.human")
	default:
		return role
	}
}

// WikiCategoryLabel translates knowledge graph node category keys.
func WikiCategoryLabel(cat string) string {
	switch strings.ToLower(strings.TrimSpace(cat)) {
	case "project":
		return T("library.wiki.cat_project")
	case "topic":
		return T("library.wiki.cat_topic")
	case "session":
		return T("library.wiki.cat_session")
	case "client":
		return T("library.wiki.cat_client")
	case "contact":
		return T("library.wiki.cat_contact")
	case "other":
		return T("library.wiki.cat_other")
	default:
		return cat
	}
}

// RuleMandateLabel translates rule execution mandate labels.
func RuleMandateLabel(m string) string {
	switch strings.ToLower(strings.TrimSpace(m)) {
	case "", "none", "remind":
		return T("settings.rules.mandate_none")
	case "create":
		return T("settings.rules.mandate_create")
	case "create_and_delegate":
		return T("settings.rules.mandate_delegate")
	default:
		return m
	}
}

// DocKindLabel translates document format/kind labels.
func DocKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "folder":
		return T("library.docs.kind_folder")
	case "markdown":
		return T("library.docs.kind_markdown")
	case "html":
		return T("library.docs.kind_html")
	case "code":
		return T("library.docs.kind_code")
	case "file":
		return T("library.docs.kind_file")
	case "document":
		return T("library.docs.kind_document")
	default:
		return kind
	}
}

// SearchSourceLabel translates library search result source chips.
func SearchSourceLabel(src string) string {
	switch strings.ToLower(strings.TrimSpace(src)) {
	case "live":
		return T("library.search.source_live")
	case "message":
		return T("library.search.source_message")
	case "document":
		return T("library.search.source_document")
	case "work_item":
		return T("library.search.source_work_item")
	case "room":
		return T("library.search.source_room")
	case "pocket_note":
		return T("library.search.source_pocket_note")
	case "routine":
		return T("library.search.source_routine")
	case "memory":
		return T("library.search.source_memory")
	case "wiki":
		return T("library.search.source_wiki")
	case "hybrid":
		return T("library.search.source_hybrid")
	case "semantic":
		return T("library.search.source_semantic")
	case "offline_cache", "offline cache":
		return T("library.search.filter_offline")
	default:
		return src
	}
}

// RoomPresenceLabel translates room left/joined status indicators.
func RoomPresenceLabel(left bool) string {
	if left {
		return T("rooms.left_badge")
	}
	return T("rooms.joined_badge")
}

// ServerURLModeLabel translates Companion Gateway server_url_mode values.
func ServerURLModeLabel(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "local":
		return T("live.compute.url_mode.local")
	case "remote":
		return T("live.compute.url_mode.remote")
	case "unconfigured":
		return T("live.compute.url_mode.unconfigured")
	default:
		return mode
	}
}

// LocalModelActionLabel translates local model action identifiers for status toasts.
func LocalModelActionLabel(action string) string {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "download", "pull":
		return T("live.compute.model_action.download")
	case "cancel", "cancel_pull":
		return T("live.compute.model_action.cancel")
	case "load":
		return T("live.compute.model_action.load")
	case "force_load":
		return T("live.compute.model_action.force_load")
	case "make_room_load", "make_room":
		return T("live.compute.model_action.make_room_load")
	case "unload":
		return T("live.compute.model_action.unload")
	case "remove":
		return T("live.compute.model_action.remove")
	case "recheck":
		return T("live.compute.model_action.recheck")
	default:
		return action
	}
}

// TerminalBlockKindLabel translates structured herdr-core blocked sub-kinds
// ("permission", "question", "auth") into compact pill labels.
func TerminalBlockKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "permission", "approval":
		return T("terminals.block_kind.permission")
	case "question":
		return T("terminals.block_kind.question")
	case "auth":
		return T("terminals.block_kind.auth")
	default:
		return ""
	}
}

// BrowserModeLabel translates browser connection mode identifiers.
func BrowserModeLabel(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "isolated":
		return T("live.compute.browser_mode.isolated")
	case "user_chrome":
		return T("live.compute.browser_mode.user_chrome")
	case "extension":
		return T("live.compute.browser_mode.extension")
	default:
		return mode
	}
}

// ReactionLabel translates quick reaction identifiers into concise human-readable text.
func ReactionLabel(id string) string {
	switch strings.ToLower(strings.TrimSpace(id)) {
	case "thumbs_up":
		return T("chat.react.thumbs_up")
	case "heart":
		return T("chat.react.heart")
	case "eyes":
		return T("chat.react.eyes")
	case "tada":
		return T("chat.react.tada")
	case "check":
		return T("chat.react.check")
	default:
		return id
	}
}

// MemoryKindLabel translates Personal Memory entry kinds ("daily", "weekly", "meeting").
func MemoryKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "":
		return T("library.memory.journal_kind")
	case "daily":
		return T("library.memory.kind.daily")
	case "weekly":
		return T("library.memory.kind.weekly")
	case "meeting":
		return T("library.memory.kind.meeting")
	default:
		return kind
	}
}

// DocVersionSourceLabel translates Document version source enums.
func DocVersionSourceLabel(src string) string {
	switch strings.ToLower(strings.TrimSpace(src)) {
	case "editor":
		return T("library.docs.ver_source.editor")
	case "upload":
		return T("library.docs.ver_source.upload")
	case "agent":
		return T("library.docs.ver_source.agent")
	case "import":
		return T("library.docs.ver_source.import")
	case "restore":
		return T("library.docs.ver_source.restore")
	case "api":
		return T("library.docs.ver_source.api")
	case "manual":
		return T("library.docs.ver_source.manual")
	case "auto":
		return T("library.docs.ver_source.auto")
	default:
		return src
	}
}

// DocHistoryTriggerLabel translates Document history checkpoint trigger enums.
func DocHistoryTriggerLabel(tr string) string {
	switch strings.ToLower(strings.TrimSpace(tr)) {
	case "idle":
		return T("library.docs.trigger.idle")
	case "manual":
		return T("library.docs.trigger.manual")
	case "agent_edit":
		return T("library.docs.trigger.agent_edit")
	case "restore":
		return T("library.docs.trigger.restore")
	case "checkpoint":
		return T("library.docs.trigger.checkpoint")
	default:
		return tr
	}
}

// WorkActivityKindLabel translates WorkItemActivityKind timeline event enums.
func WorkActivityKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "created":
		return T("work.activity.created")
	case "metadata_updated":
		return T("work.activity.metadata_updated")
	case "state_transitioned":
		return T("work.activity.state_transitioned")
	case "archived":
		return T("work.activity.archived")
	case "unarchived":
		return T("work.activity.unarchived")
	case "assignment_added":
		return T("work.activity.assignment_added")
	case "assignment_removed":
		return T("work.activity.assignment_removed")
	case "access_grant_added":
		return T("work.activity.access_grant_added")
	case "access_grant_removed":
		return T("work.activity.access_grant_removed")
	case "comment_edited":
		return T("work.activity.comment_edited")
	case "comment_deleted":
		return T("work.activity.comment_deleted")
	case "work_room_created":
		return T("work.activity.work_room_created")
	case "execution_control_requested":
		return T("work.activity.execution_control_requested")
	case "task_recovery_decision":
		return T("work.activity.task_recovery_decision")
	case "mandate_recorded":
		return T("work.activity.mandate_recorded")
	default:
		return kind
	}
}

// TaskControlLabel translates Task execution desired_control directives.
func TaskControlLabel(ctrl string) string {
	switch strings.ToLower(strings.TrimSpace(ctrl)) {
	case "run":
		return T("work.control.run")
	case "pause":
		return T("work.control.pause")
	case "stop":
		return T("work.control.stop")
	case "cancel":
		return T("work.control.cancel")
	case "resume":
		return T("work.control.resume")
	case "none":
		return T("work.control.none")
	default:
		return ctrl
	}
}

// RuleSourceLabel translates proactive rule provenance source labels.
func RuleSourceLabel(src string) string {
	switch strings.ToLower(strings.TrimSpace(src)) {
	case "user":
		return T("settings.rules.source.user")
	case "manual":
		return T("settings.rules.source.manual")
	case "learned":
		return T("settings.rules.source.learned")
	case "extracted":
		return T("settings.rules.source.extracted")
	case "system":
		return T("settings.rules.source.system")
	case "shadow":
		return T("settings.rules.source.shadow")
	case "agent":
		return T("settings.rules.source.agent")
	case "delegation":
		return T("settings.rules.source.delegation")
	default:
		return src
	}
}

// BiometricKindLabel translates mygo biometrics.Kind values into user-facing labels.
func BiometricKindLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "face":
		return T("settings.prefs.bio_kind.face")
	case "fingerprint":
		return T("settings.prefs.bio_kind.fingerprint")
	case "iris":
		return T("settings.prefs.bio_kind.iris")
	case "passcode":
		return T("settings.prefs.bio_kind.passcode")
	case "biometric":
		return T("settings.prefs.bio_kind.biometric")
	default:
		return kind
	}
}

// AgentActionLabel translates agent_change decision card action verbs.
func AgentActionLabel(action string) string {
	switch strings.ToLower(strings.TrimSpace(action)) {
	case "create":
		return T("decision.agent_action.create")
	case "update":
		return T("decision.agent_action.update")
	case "delete":
		return T("decision.agent_action.delete")
	case "enable":
		return T("decision.agent_action.enable")
	case "disable":
		return T("decision.agent_action.disable")
	default:
		return action
	}
}

// WeekdayLabel translates API weekday names ("monday".."sunday").
func WeekdayLabel(day string) string {
	switch strings.ToLower(strings.TrimSpace(day)) {
	case "monday":
		return T("work.routines.weekday.monday")
	case "tuesday":
		return T("work.routines.weekday.tuesday")
	case "wednesday":
		return T("work.routines.weekday.wednesday")
	case "thursday":
		return T("work.routines.weekday.thursday")
	case "friday":
		return T("work.routines.weekday.friday")
	case "saturday":
		return T("work.routines.weekday.saturday")
	case "sunday":
		return T("work.routines.weekday.sunday")
	default:
		return day
	}
}

// SystemPermissionLabel translates host OS permission identifiers (such as
// "screen_recording" or "accessibility") into localized user-facing labels.
func SystemPermissionLabel(id string) string {
	switch strings.ToLower(strings.TrimSpace(id)) {
	case "screen_recording":
		return T("live.compute.perm.screen_recording")
	case "accessibility":
		return T("live.compute.perm.accessibility")
	case "microphone":
		return T("live.compute.perm.microphone")
	case "camera":
		return T("live.compute.perm.camera")
	case "automation":
		return T("live.compute.perm.automation")
	case "full_disk_access":
		return T("live.compute.perm.full_disk_access")
	case "input_monitoring":
		return T("live.compute.perm.input_monitoring")
	default:
		return id
	}
}

// TelemetryBottleneckLabel translates local LLM inference bottleneck kind enums
// into localized user-facing labels.
func TelemetryBottleneckLabel(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "idle":
		return T("live.telemetry.bottleneck.idle")
	case "healthy":
		return T("live.telemetry.bottleneck.healthy")
	case "memory_bw_bound":
		return T("live.telemetry.bottleneck.memory_bw_bound")
	case "kv_cache_bound":
		return T("live.telemetry.bottleneck.kv_cache_bound")
	case "vram_pressure":
		return T("live.telemetry.bottleneck.vram_pressure")
	case "thermal_throttled":
		return T("live.telemetry.bottleneck.thermal_throttled")
	case "prefill_compute_bound":
		return T("live.telemetry.bottleneck.prefill_compute_bound")
	default:
		return kind
	}
}

// VoiceErrorLabel localizes a voice session error code. API codes reuse the
// shared err.* copy so an expired session or revoked permission stays
// actionable; unmapped codes render the generic failure message and leave the
// raw code to the caller's diagnostic detail.
func VoiceErrorLabel(code string) string {
	trimmed := strings.TrimSpace(code)
	switch strings.ToUpper(trimmed) {
	case "":
		return ""
	case "NOT_CONNECTED":
		return T("voice.err.not_connected")
	case "PERMISSION_ERROR":
		return T("voice.err.permission_error")
	case "PERMISSION_DENIED":
		return T("voice.err.permission_denied")
	case "AUDIO_CAPTURE_ERROR":
		return T("voice.err.audio_capture_error")
	case "AUDIO_PLAYBACK_ERROR":
		return T("voice.err.audio_playback_error")
	case "LIVEKIT_CONNECT_FAILED":
		return T("voice.err.livekit_connect_failed")
	case "LIVEKIT_LOOPBACK_UNREACHABLE":
		return T("voice.err.loopback_unreachable")
	case "OPUS_ENCODER_ERROR":
		return T("voice.err.opus_encoder_error")
	case "CAPTURE_ERROR":
		return T("voice.err.capture_error")
	case "RUNTIME_DISCONNECTED":
		return T("voice.err.runtime_disconnected")
	case "CONNECTION_LOST":
		return T("voice.err.connection_lost")
	case "UNAUTHENTICATED", "SESSION_EXPIRED":
		return T("err.session_expired")
	case "FORBIDDEN":
		return T("err.forbidden")
	case "NOT_FOUND":
		return T("err.not_found")
	case "RATE_LIMITED":
		return T("err.rate_limited")
	case "SERVICE_UNAVAILABLE":
		return T("err.service_unavailable")
	case "INVALID_LIVEKIT_ENDPOINT":
		return T("voice.err.livekit_connect_failed")
	case "VOICE_ERROR":
		return T("err.unexpected")
	case "TIMEOUT":
		return T("err.timeout")
	case "NETWORK":
		return T("err.network_unreachable")
	case "TLS_MISMATCH":
		return T("err.tls_mismatch")
	case "PLAIN_HTTP":
		return T("err.plain_http_disallowed")
	default:
		return T("err.unexpected")
	}
}

// PrivacyTaskKindLabel translates Privacy Airlock / Hybrid Router workload kinds
// (such as "background_memory" or "meeting_notes") into localized display names,
// falling back to rune-safe title-casing for unknown custom workload identifiers.
func PrivacyTaskKindLabel(kind string) string {
	trimmed := strings.TrimSpace(kind)
	if trimmed == "" {
		return ""
	}
	if !utf8.ValidString(trimmed) {
		trimmed = strings.ToValidUTF8(trimmed, "\uFFFD")
	}
	norm := strings.ToLower(strings.ReplaceAll(trimmed, "-", "_"))
	switch norm {
	case "background_memory":
		return T("privacy.task_kind.background_memory")
	case "wiki_refresh":
		return T("privacy.task_kind.wiki_refresh")
	case "proactive_shadow":
		return T("privacy.task_kind.proactive_shadow")
	case "meeting_notes":
		return T("privacy.task_kind.meeting_notes")
	case "title_generation":
		return T("privacy.task_kind.title_generation")
	case "tool_review":
		return T("privacy.task_kind.tool_review")
	case "interactive_chat":
		return T("privacy.task_kind.interactive_chat")
	case "deep_coding":
		return T("privacy.task_kind.deep_coding")
	case "task_delegation":
		return T("privacy.task_kind.task_delegation")
	}
	rawParts := strings.Split(strings.ReplaceAll(trimmed, "-", "_"), "_")
	parts := make([]string, 0, len(rawParts))
	for _, p := range rawParts {
		if p == "" {
			continue
		}
		r, size := utf8.DecodeRuneInString(p)
		parts = append(parts, string(unicode.ToUpper(r))+p[size:])
	}
	return strings.Join(parts, " ")
}

// CliActionPresentation holds the authoritative client-localized labels and
// default safety posture for a canonical Tier C cli_action_confirmation code.
type CliActionPresentation struct {
	Known             bool
	Title             string
	ApproveLabel      string
	DenyLabel         string
	DefaultCritical   bool
	SecurityDowngrade bool
	Irreversible      bool
}

type cliActionCatalogMeta struct {
	titleKey          string
	approveKey        string
	denyKey           string
	defaultCritical   bool
	securityDowngrade bool
	irreversible      bool
}

var canonicalCliActionCatalog = map[string]cliActionCatalogMeta{
	"privacy.policy.downgrade": {
		titleKey:          "decision.cli_action.action.privacy_policy_downgrade.title",
		approveKey:        "decision.cli_action.action.privacy_policy_downgrade.approve",
		denyKey:           "decision.cli_action.action.privacy_policy_downgrade.deny",
		defaultCritical:   true,
		securityDowngrade: true,
	},
	"privacy.routing.downgrade": {
		titleKey:          "decision.cli_action.action.privacy_routing_downgrade.title",
		approveKey:        "decision.cli_action.action.privacy_routing_downgrade.approve",
		denyKey:           "decision.cli_action.action.privacy_routing_downgrade.deny",
		defaultCritical:   true,
		securityDowngrade: true,
	},
	"privacy.glossary.remove_or_clear": {
		titleKey:          "decision.cli_action.action.privacy_glossary_remove_or_clear.title",
		approveKey:        "decision.cli_action.action.privacy_glossary_remove_or_clear.approve",
		denyKey:           "decision.cli_action.action.privacy_glossary_remove_or_clear.deny",
		defaultCritical:   true,
		securityDowngrade: true,
		irreversible:      true,
	},
	"privacy.vault.clear": {
		titleKey:        "decision.cli_action.action.privacy_vault_clear.title",
		approveKey:      "decision.cli_action.action.privacy_vault_clear.approve",
		denyKey:         "decision.cli_action.action.privacy_vault_clear.deny",
		defaultCritical: true,
		irreversible:    true,
	},
	"models.download": {
		titleKey:   "decision.cli_action.action.models_download.title",
		approveKey: "decision.cli_action.action.models_download.approve",
		denyKey:    "decision.cli_action.action.models_download.deny",
	},
	"models.remove": {
		titleKey:        "decision.cli_action.action.models_remove.title",
		approveKey:      "decision.cli_action.action.models_remove.approve",
		denyKey:         "decision.cli_action.action.models_remove.deny",
		defaultCritical: true,
		irreversible:    true,
	},
	"models.load.force_memory": {
		titleKey:        "decision.cli_action.action.models_load_force_memory.title",
		approveKey:      "decision.cli_action.action.models_load_force_memory.approve",
		denyKey:         "decision.cli_action.action.models_load_force_memory.deny",
		defaultCritical: true,
	},
	"models.kit.apply": {
		titleKey:   "decision.cli_action.action.models_kit_apply.title",
		approveKey: "decision.cli_action.action.models_kit_apply.approve",
		denyKey:    "decision.cli_action.action.models_kit_apply.deny",
	},
	"models.source.switch": {
		titleKey:          "decision.cli_action.action.models_source_switch.title",
		approveKey:        "decision.cli_action.action.models_source_switch.approve",
		denyKey:           "decision.cli_action.action.models_source_switch.deny",
		defaultCritical:   true,
		securityDowngrade: true,
	},
	"models.magpie.takeover": {
		titleKey:        "decision.cli_action.action.models_magpie_takeover.title",
		approveKey:      "decision.cli_action.action.models_magpie_takeover.approve",
		denyKey:         "decision.cli_action.action.models_magpie_takeover.deny",
		defaultCritical: true,
	},
	"models.magpie.restore": {
		titleKey:   "decision.cli_action.action.models_magpie_restore.title",
		approveKey: "decision.cli_action.action.models_magpie_restore.approve",
		denyKey:    "decision.cli_action.action.models_magpie_restore.deny",
	},
	"ambient.recall.enable": {
		titleKey:        "decision.cli_action.action.ambient_recall_enable.title",
		approveKey:      "decision.cli_action.action.ambient_recall_enable.approve",
		denyKey:         "decision.cli_action.action.ambient_recall_enable.deny",
		defaultCritical: true,
	},
	"ambient.recall.delete_recent": {
		titleKey:        "decision.cli_action.action.ambient_recall_delete_recent.title",
		approveKey:      "decision.cli_action.action.ambient_recall_delete_recent.approve",
		denyKey:         "decision.cli_action.action.ambient_recall_delete_recent.deny",
		defaultCritical: true,
		irreversible:    true,
	},
	"widgets.desktop_pin": {
		titleKey:        "decision.cli_action.action.widgets_desktop_pin.title",
		approveKey:      "decision.cli_action.action.widgets_desktop_pin.approve",
		denyKey:         "decision.cli_action.action.widgets_desktop_pin.deny",
		defaultCritical: true,
	},
	"room.archive": {
		titleKey:   "decision.cli_action.action.room_archive.title",
		approveKey: "decision.cli_action.action.room_archive.approve",
		denyKey:    "decision.cli_action.action.room_archive.deny",
	},
	"prefs.security.change": {
		titleKey:          "decision.cli_action.action.prefs_security_change.title",
		approveKey:        "decision.cli_action.action.prefs_security_change.approve",
		denyKey:           "decision.cli_action.action.prefs_security_change.deny",
		defaultCritical:   true,
		securityDowngrade: true,
	},
}

// CanonicalCliActionCodes returns the sorted list of the 16 canonical Tier C
// CLI action codes localized by the Mobile client.
func CanonicalCliActionCodes() []string {
	codes := make([]string, 0, len(canonicalCliActionCatalog))
	for code := range canonicalCliActionCatalog {
		codes = append(codes, code)
	}
	for i := 1; i < len(codes); i++ {
		for j := i; j > 0 && codes[j] < codes[j-1]; j-- {
			codes[j], codes[j-1] = codes[j-1], codes[j]
		}
	}
	return codes
}

func sanitizeCliActionCode(raw string) string {
	cleaned := strings.Map(func(r rune) rune {
		if r < 0x20 || (r >= 0x7F && r <= 0x9F) || r == 0x061C || r == 0x200E || r == 0x200F ||
			(r >= 0x2028 && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) {
			return -1
		}
		return r
	}, raw)
	cleaned = strings.ToLower(strings.TrimSpace(cleaned))
	if runes := []rune(cleaned); len(runes) > 96 {
		cleaned = string(runes[:96])
	}
	return cleaned
}

// CliActionPresentationForCode resolves the authoritative client-localized
// title, approve/deny labels, and default safety flags for a Tier C action code.
// Untrusted text is never mixed into the title; unknown codes fall back cleanly.
func CliActionPresentationForCode(actionCode string) CliActionPresentation {
	code := sanitizeCliActionCode(actionCode)
	switch code {
	case "privacy.mode.downgrade":
		code = "privacy.policy.downgrade"
	case "privacy.vault.purge":
		code = "privacy.vault.clear"
	}
	if meta, ok := canonicalCliActionCatalog[code]; ok {
		return CliActionPresentation{
			Known:             true,
			Title:             T(meta.titleKey),
			ApproveLabel:      T(meta.approveKey),
			DenyLabel:         T(meta.denyKey),
			DefaultCritical:   meta.defaultCritical,
			SecurityDowngrade: meta.securityDowngrade,
			Irreversible:      meta.irreversible,
		}
	}
	title := T("decision.cli_action.fallback_title_empty")
	if code != "" {
		title = Tf("decision.cli_action.fallback_title", map[string]any{"action_code": code})
	}
	return CliActionPresentation{
		Known:           false,
		Title:           title,
		ApproveLabel:    T("decision.cli_action.fallback_approve"),
		DenyLabel:       T("decision.cli_action.fallback_deny"),
		DefaultCritical: true,
	}
}

// CliActionDiffFieldLabel translates canonical frozen_diff[].field English keys
// into localized Mobile labels, falling back to rune-safe title-casing.
func CliActionDiffFieldLabel(field string) string {
	trimmed := strings.TrimSpace(field)
	if trimmed == "" {
		return ""
	}
	if !utf8.ValidString(trimmed) {
		trimmed = strings.ToValidUTF8(trimmed, "\uFFFD")
	}
	norm := strings.ToLower(strings.ReplaceAll(trimmed, "-", "_"))
	switch norm {
	case "privacy_mode":
		return T("decision.cli_action.diff_field.privacy_mode")
	case "mode":
		return T("decision.cli_action.diff_field.mode")
	case "task_kind":
		return T("decision.cli_action.diff_field.task_kind")
	case "routing_tier", "tier":
		return T("decision.cli_action.diff_field.routing_tier")
	case "require_airlock", "require_privacy_airlock_on_cloud":
		return T("decision.cli_action.diff_field.require_airlock")
	case "glossary_count":
		return T("decision.cli_action.diff_field.glossary_count")
	case "vault_entries":
		return T("decision.cli_action.diff_field.vault_entries")
	case "model_id", "model":
		return T("decision.cli_action.diff_field.model_id")
	case "disk_size":
		return T("decision.cli_action.diff_field.disk_size")
	case "memory_guard", "memory_guard_override":
		return T("decision.cli_action.diff_field.memory_guard")
	case "gateway_target":
		return T("decision.cli_action.diff_field.gateway_target")
	case "gateway_port", "port":
		return T("decision.cli_action.diff_field.gateway_port")
	case "magpie_takeover":
		return T("decision.cli_action.diff_field.magpie_takeover")
	case "runtime":
		return T("decision.cli_action.diff_field.runtime")
	case "screen_recall":
		return T("decision.cli_action.diff_field.screen_recall")
	case "time_window":
		return T("decision.cli_action.diff_field.time_window")
	case "desktop_pinned":
		return T("decision.cli_action.diff_field.desktop_pinned")
	case "room_state":
		return T("decision.cli_action.diff_field.room_state")
	case "setting_key":
		return T("decision.cli_action.diff_field.setting_key")
	case "computer":
		return T("decision.cli_action.diff_field.computer")
	case "model_source":
		return T("decision.cli_action.diff_field.model_source")
	case "kit_version":
		return T("decision.cli_action.diff_field.kit_version")
	}
	rawParts := strings.Split(strings.ReplaceAll(trimmed, "-", "_"), "_")
	parts := make([]string, 0, len(rawParts))
	for _, p := range rawParts {
		if p == "" {
			continue
		}
		r, size := utf8.DecodeRuneInString(p)
		parts = append(parts, string(unicode.ToUpper(r))+p[size:])
	}
	return strings.Join(parts, " ")
}

// CliActionDiffValueLabel localizes well-known enum values in frozen_diff
// before/after cells while preserving literal identifiers and numeric metrics.
func CliActionDiffValueLabel(field, raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	normField := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(field), "-", "_"))
	if normField == "task_kind" {
		return PrivacyTaskKindLabel(trimmed)
	}
	normVal := strings.ToLower(strings.ReplaceAll(trimmed, "-", "_"))
	switch normVal {
	case "strict":
		return T("decision.cli_action.val.strict")
	case "balanced":
		return T("decision.cli_action.val.balanced")
	case "standard":
		return T("decision.cli_action.val.standard")
	case "permissive":
		return T("decision.cli_action.val.permissive")
	case "off", "false", "disabled":
		if normField == "privacy_mode" || normField == "mode" || normField == "require_airlock" || normField == "require_privacy_airlock_on_cloud" || normField == "memory_guard" || normField == "memory_guard_override" || normField == "magpie_takeover" || normField == "screen_recall" || normField == "desktop_pinned" {
			return T("decision.cli_action.val.off")
		}
	case "on", "true", "enabled":
		if normField == "privacy_mode" || normField == "mode" || normField == "require_airlock" || normField == "require_privacy_airlock_on_cloud" || normField == "memory_guard" || normField == "memory_guard_override" || normField == "magpie_takeover" || normField == "screen_recall" || normField == "desktop_pinned" {
			return T("decision.cli_action.val.on")
		}
	case "local_only":
		return T("decision.cli_action.val.local_only")
	case "local_first_escalate":
		return T("decision.cli_action.val.local_first_escalate")
	case "cloud_with_airlock":
		return T("decision.cli_action.val.cloud_with_airlock")
	case "cloud_direct":
		return T("decision.cli_action.val.cloud_direct")
	case "active":
		if normField == "room_state" {
			return T("decision.cli_action.val.active")
		}
	case "archived":
		if normField == "room_state" {
			return T("decision.cli_action.val.archived")
		}
	}
	return trimmed
}
