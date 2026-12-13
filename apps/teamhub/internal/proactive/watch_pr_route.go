package proactive

import (
	"context"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

// NormalizeWatchPREvent converts a GitHub proactive Event (either already using
// canonical watch-pr event kinds or carrying raw GitHub webhook metadata) into
// a structured reminder.WatchPREvent for the composite watch-pr state machine.
func NormalizeWatchPREvent(event Event, key SubscriptionKey) *reminder.WatchPREvent {
	if key.SourceType != SubscriptionSourceGitHub {
		return nil
	}
	canonicalKind, reviewState, hasConflict := resolveWatchPRKindAndState(event)
	if canonicalKind == "" {
		return nil
	}
	watchEv := &reminder.WatchPREvent{
		PRSubject:       key.NormalizedKey,
		EventKind:       canonicalKind,
		ReviewState:     reviewState,
		HasConflict:     hasConflict,
		Summary:         event.Summary,
		WebhookEndpoint: event.WebhookEndpointID,
	}
	if event.GitHub != nil {
		watchEv.HeadSHA = strings.ToLower(strings.TrimSpace(event.GitHub.HeadSHA))
		watchEv.CommentBody = strings.TrimSpace(event.GitHub.CommentBody)
		watchEv.CheckConclusion = strings.ToLower(strings.TrimSpace(event.GitHub.Conclusion))
		watchEv.SourceEventType = strings.ToLower(strings.TrimSpace(event.GitHub.EventType))
		if watchEv.SourceEventType == "" {
			watchEv.SourceEventType = strings.ToLower(strings.TrimSpace(event.Kind))
		}
		if watchEv.ReviewState == "" {
			watchEv.ReviewState = strings.ToLower(strings.TrimSpace(event.GitHub.ReviewState))
		}
		if strings.EqualFold(strings.TrimSpace(event.GitHub.MergeableState), "dirty") {
			watchEv.HasConflict = true
		}
	}
	if event.Actor != nil {
		watchEv.ActorHandle = strings.TrimSpace(event.Actor.Handle)
		watchEv.ActorID = strings.TrimSpace(event.Actor.ID)
		watchEv.ActorDisplay = strings.TrimSpace(event.Actor.DisplayName)
		watchEv.ActorKind = string(event.Actor.Kind)
	}
	return watchEv
}

func resolveWatchPRKindAndState(event Event) (kind, reviewState string, hasConflict bool) {
	rawKind := strings.ToLower(strings.TrimSpace(event.Kind))
	if isCanonicalWatchPREventKind(rawKind) {
		if rawKind == "pr_conflicted" {
			hasConflict = true
		}
		if event.GitHub != nil {
			reviewState = strings.ToLower(strings.TrimSpace(event.GitHub.ReviewState))
			if strings.EqualFold(strings.TrimSpace(event.GitHub.MergeableState), "dirty") {
				hasConflict = true
			}
		}
		return rawKind, reviewState, hasConflict
	}

	var action, conclusion, mergeableState string
	var merged bool
	if event.GitHub != nil {
		if rawKind == "" {
			rawKind = strings.ToLower(strings.TrimSpace(event.GitHub.EventType))
		}
		action = strings.ToLower(strings.TrimSpace(event.GitHub.Action))
		conclusion = strings.ToLower(strings.TrimSpace(event.GitHub.Conclusion))
		reviewState = strings.ToLower(strings.TrimSpace(event.GitHub.ReviewState))
		merged = event.GitHub.Merged
		mergeableState = strings.ToLower(strings.TrimSpace(event.GitHub.MergeableState))
		hasConflict = mergeableState == "dirty"
	}

	switch rawKind {
	case "pull_request":
		switch action {
		case "closed":
			if merged {
				return "pr_merged", "", false
			}
			return "pr_closed", "", false
		case "synchronize":
			return "pr_pushed", "", hasConflict
		default:
			if hasConflict {
				return "pr_conflicted", "", true
			}
			return "", "", false
		}

	case "check_run", "check_suite", "workflow_run":
		if action != "" && action != "completed" && conclusion == "" {
			return "", "", false
		}
		switch conclusion {
		case "failure", "timed_out", "action_required", "startup_failure", "stale":
			return "ci_failed", "", hasConflict
		case "success":
			// A single check_run passing does not prove the full PR check suite passed.
			if rawKind == "check_run" {
				return "ci_finished", "", hasConflict
			}
			return "ci_passed", "", hasConflict
		case "neutral", "skipped":
			// Skipped or neutral checks are non-conclusive and must never declare ready_to_merge.
			return "ci_finished", "", hasConflict
		default:
			if action == "completed" || conclusion != "" {
				return "ci_finished", "", hasConflict
			}
			return "", "", false
		}

	case "status":
		switch conclusion {
		case "failure", "error":
			return "ci_failed", "", hasConflict
		case "success":
			return "ci_passed", "", hasConflict
		default:
			return "", "", false
		}

	case "pull_request_review":
		if action == "dismissed" {
			return "review", "dismissed", hasConflict
		}
		if action == "" || action == "submitted" {
			return "review", reviewState, hasConflict
		}
		return "", "", false

	case "pull_request_review_comment":
		if action == "" || action == "created" {
			return "review_comment", reviewState, hasConflict
		}
		return "", "", false

	case "issue_comment":
		if action == "" || action == "created" {
			return "comment", reviewState, hasConflict
		}
		return "", "", false

	default:
		return "", "", false
	}
}

func isCanonicalWatchPREventKind(kind string) bool {
	switch kind {
	case "ci_finished", "ci_passed", "ci_failed",
		"pr_conflicted", "pr_merged", "pr_closed",
		"review", "review_comment", "comment", "pr_pushed":
		return true
	default:
		return false
	}
}

// BuildOnceWaitEvent converts a proactive Event into the reminder.OnceWaitEvent
// dispatched by routeOnceWaitEvent, preserving raw EventKind for plain
// once_wait matching alongside the optional normalized WatchPR projection.
func BuildOnceWaitEvent(owner Owner, event Event) (reminder.OnceWaitEvent, bool) {
	key, ok := matchableSubscriptionKey(event)
	if !ok {
		return reminder.OnceWaitEvent{}, false
	}
	return reminder.OnceWaitEvent{
		TenantID:          owner.TenantID,
		OwnerActorID:      owner.ActorID,
		Source:            string(key.SourceType),
		Key:               key.NormalizedKey,
		EventKind:         event.Kind,
		Summary:           event.Summary,
		WebhookEndpointID: event.WebhookEndpointID,
		WatchPR:           NormalizeWatchPREvent(event, key),
	}, true
}

func (s *Service) routeOnceWaitEvent(ctx context.Context, owner Owner, event Event) (reminder.OnceWaitDispatchResult, error) {
	reminders := s.reminderService()
	if reminders == nil {
		return reminder.OnceWaitDispatchResult{}, nil
	}
	onceWaitEv, ok := BuildOnceWaitEvent(owner, event)
	if !ok {
		return reminder.OnceWaitDispatchResult{}, nil
	}
	return reminders.TriggerOnceWaitDetailed(ctx, onceWaitEv)
}
