// Package notificationprefs stores per-Account notification preferences and
// evaluates the authoritative cross-channel policy for background sub-session
// notifications.
package notificationprefs

import "strings"

// SubsessionOrigin classifies who started a background sub-session or delegated
// task. Unknown origins fail open so alerts are never silently dropped.
type SubsessionOrigin string

const (
	// OriginAgentSpawned marks a background sub-session or delegated task
	// automatically started by an Agent.
	OriginAgentSpawned SubsessionOrigin = "agent_spawned"
	// OriginUserInitiated marks a side chat or sub-session explicitly opened
	// by the Human.
	OriginUserInitiated SubsessionOrigin = "user_initiated"
	// OriginUnknown marks missing or unrecognized provenance and always fails
	// open (never suppressed).
	OriginUnknown SubsessionOrigin = "unknown"
)

// EventKind identifies the structured notification event class evaluated by
// the sub-session quiet gate.
type EventKind string

const (
	// EventCompletion marks an ordinary finished sub-session or delegated task.
	EventCompletion EventKind = "completion"
	// EventFailure marks an ordinary failed sub-session or delegated task.
	EventFailure EventKind = "failure"
	// EventNeedsYou marks an actionable Needs You event requiring user input.
	EventNeedsYou EventKind = "needs_you"
	// EventApproval marks an approval or authorization prompt.
	EventApproval EventKind = "approval"
	// EventQuestionCard marks an unanswered interactive Question Card.
	EventQuestionCard EventKind = "question_card"
)

// PolicyReason explains why EvaluateSubsessionNotification allowed or
// suppressed a notification delivery.
type PolicyReason string

const (
	// ReasonMandatoryBypassActionable indicates an approval, Needs You, or
	// question-card event bypassed the quiet setting unconditionally.
	ReasonMandatoryBypassActionable PolicyReason = "mandatory_bypass_actionable"
	// ReasonQuietAgentSubsession indicates an agent-spawned completion or
	// failure was silenced while sub-session completion notifications are off.
	ReasonQuietAgentSubsession PolicyReason = "quiet_agent_subsession"
	// ReasonSubsessionNotificationsEnabled indicates the user opted in to
	// sub-session completion notifications.
	ReasonSubsessionNotificationsEnabled PolicyReason = "subsession_notifications_enabled"
	// ReasonUserInitiatedAlwaysNotify indicates a human-initiated sub-session
	// is never silenced by the background sub-session setting.
	ReasonUserInitiatedAlwaysNotify PolicyReason = "user_initiated_always_notify"
	// ReasonFailOpenUnknownOrigin indicates missing or unrecognized origin
	// metadata failed open so alerts are not missed.
	ReasonFailOpenUnknownOrigin PolicyReason = "fail_open_unknown_origin"
)

// DispatchDecision is the authoritative verdict shared across TeamHub push,
// proactive wake, desktop, and web notification channels.
type DispatchDecision struct {
	Notify        bool
	Suppress      bool
	RecordHistory bool
	Reason        PolicyReason
}

// NormalizeOrigin converts a raw persisted or label origin token into a known
// SubsessionOrigin, failing open to OriginUnknown for unrecognized values.
func NormalizeOrigin(raw string) SubsessionOrigin {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "agent_spawned", "agent_delegate", "agent_delegated", "delegated_task", "agent_dispatch", "subagent", "subsession", "background_subsession":
		return OriginAgentSpawned
	case "user_initiated", "user", "human", "human_initiated", "manual", "interactive":
		return OriginUserInitiated
	default:
		return OriginUnknown
	}
}

// ClassifyHerdrCoreOrigin resolves the SubsessionOrigin of a herdr-core
// terminal from structured labels and parent lineage. Explicit user labels
// always win; absent or ambiguous metadata fails open to OriginUnknown.
func ClassifyHerdrCoreOrigin(labels map[string]string, parent string) SubsessionOrigin {
	if labels != nil {
		if rawOrigin, ok := labels["linger.origin"]; ok && strings.TrimSpace(rawOrigin) != "" {
			return NormalizeOrigin(rawOrigin)
		}
	}
	if strings.TrimSpace(parent) != "" {
		return OriginAgentSpawned
	}
	return OriginUnknown
}

// ClassifyTaskSourceOrigin resolves the SubsessionOrigin of a delegated Work
// Item or Room from its task source key and creator actor kind.
func ClassifyTaskSourceOrigin(taskSourceKey, creatorKind string) SubsessionOrigin {
	key := strings.TrimSpace(taskSourceKey)
	if strings.HasPrefix(key, "task_delegation:") || strings.HasPrefix(key, "agent_dispatch:") {
		return OriginAgentSpawned
	}
	switch strings.ToLower(strings.TrimSpace(creatorKind)) {
	case "human":
		return OriginUserInitiated
	case "agent":
		return OriginAgentSpawned
	default:
		return OriginUnknown
	}
}

// IsMandatoryBypassEvent reports whether event is an actionable Needs You,
// approval, or question-card event that must always notify immediately.
func IsMandatoryBypassEvent(event EventKind) bool {
	switch event {
	case EventNeedsYou, EventApproval, EventQuestionCard:
		return true
	case EventCompletion, EventFailure:
		return false
	default:
		// Unrecognized event kinds fail open so critical prompts are never suppressed.
		return true
	}
}

// EvaluateSubsessionNotification returns the authoritative cross-channel
// dispatch verdict for one sub-session notification event.
//
// Invariants:
//  1. RecordHistory is always true so quiet completions and failures stay
//     inspectable in activity history and run traces.
//  2. Actionable events (needs_you, approval, question_card) always bypass the
//     quiet setting across every channel.
//  3. user_initiated and unknown origins fail open and are never silenced.
//  4. Only explicit agent_spawned ordinary completion/failure events are
//     silenced when subsessionCompletionNotifications is false (default).
func EvaluateSubsessionNotification(
	origin SubsessionOrigin,
	event EventKind,
	subsessionCompletionNotifications bool,
) DispatchDecision {
	if IsMandatoryBypassEvent(event) {
		return DispatchDecision{
			Notify:        true,
			Suppress:      false,
			RecordHistory: true,
			Reason:        ReasonMandatoryBypassActionable,
		}
	}
	switch origin {
	case OriginUserInitiated:
		return DispatchDecision{
			Notify:        true,
			Suppress:      false,
			RecordHistory: true,
			Reason:        ReasonUserInitiatedAlwaysNotify,
		}
	case OriginAgentSpawned:
		if subsessionCompletionNotifications {
			return DispatchDecision{
				Notify:        true,
				Suppress:      false,
				RecordHistory: true,
				Reason:        ReasonSubsessionNotificationsEnabled,
			}
		}
		return DispatchDecision{
			Notify:        false,
			Suppress:      true,
			RecordHistory: true,
			Reason:        ReasonQuietAgentSubsession,
		}
	default:
		return DispatchDecision{
			Notify:        true,
			Suppress:      false,
			RecordHistory: true,
			Reason:        ReasonFailOpenUnknownOrigin,
		}
	}
}
