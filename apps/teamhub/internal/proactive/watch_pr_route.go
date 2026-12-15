package proactive

import (
	"context"
	"errors"
	"slices"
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

// AllGitHubEventKinds lists all 21 canonical GitHub event kinds supported by
// once_wait Routines (10 composite watch-pr lifecycle events plus 11 extended
// repository, issue, PR, deployment, security, and Actions workflow events).
func AllGitHubEventKinds() []string {
	return []string{
		"ci_finished",
		"ci_passed",
		"ci_failed",
		"pr_conflicted",
		"pr_merged",
		"pr_closed",
		"review",
		"review_comment",
		"comment",
		"pr_pushed",
		"issue_opened",
		"issue_closed",
		"pr_opened",
		"pr_ready",
		"labeled",
		"mentioned",
		"review_requested",
		"assigned",
		"deploy_finished",
		"security_alert",
		"workflow_finished",
	}
}

// ResolveGitHubCanonicalEventKinds returns all canonical GitHub event kinds
// satisfied by event (covering all 21 supported GitHub event kinds alongside
// raw event.Kind for backwards compatibility with existing once_wait Routines).
func ResolveGitHubCanonicalEventKinds(event Event) []string {
	var kinds []string
	add := func(k string) {
		normalized := strings.ToLower(strings.TrimSpace(k))
		if normalized == "" || slices.Contains(kinds, normalized) {
			return
		}
		kinds = append(kinds, normalized)
	}

	rawKind := strings.ToLower(strings.TrimSpace(event.Kind))
	add(rawKind)

	watchKind, _, hasConflict := resolveWatchPRKindAndState(event)
	if watchKind != "" {
		add(watchKind)
	}
	if hasConflict {
		add("pr_conflicted")
	}

	var action, conclusion, deployState string
	var hasMention bool
	if event.GitHub != nil {
		if rawKind == "" {
			rawKind = strings.ToLower(strings.TrimSpace(event.GitHub.EventType))
			add(rawKind)
		}
		action = strings.ToLower(strings.TrimSpace(event.GitHub.Action))
		conclusion = strings.ToLower(strings.TrimSpace(event.GitHub.Conclusion))
		deployState = strings.ToLower(strings.TrimSpace(event.GitHub.DeploymentState))
		hasMention = event.GitHub.HasMention
	}

	switch rawKind {
	case "issues":
		switch action {
		case "opened":
			add("issue_opened")
		case "closed":
			add("issue_closed")
		case "labeled":
			add("labeled")
		case "assigned":
			add("assigned")
		}
	case "pull_request":
		switch action {
		case "opened", "reopened":
			add("pr_opened")
		case "ready_for_review":
			add("pr_ready")
		case "labeled":
			add("labeled")
		case "review_requested":
			add("review_requested")
		case "assigned":
			add("assigned")
		}
	case "workflow_run":
		if action == "" || action == "completed" || conclusion != "" {
			add("workflow_finished")
			if norm := reminder.NormalizeWorkflowConclusion(conclusion); norm != "" {
				add("workflow_finished:" + norm)
			}
		}
	case "deployment_status":
		switch deployState {
		case "success", "failure", "error", "inactive":
			add("deploy_finished")
		default:
			if deployState == "" && (conclusion == "success" || conclusion == "failure" || conclusion == "error" || conclusion == "inactive") {
				add("deploy_finished")
			}
		}
	case "dependabot_alert", "code_scanning_alert", "secret_scanning_alert", "repository_vulnerability_alert":
		switch action {
		case "", "created", "create", "reopened", "appeared_in_branch":
			add("security_alert")
		}
	case "mentioned":
		add("mentioned")
	}

	if hasMention {
		add("mentioned")
	}
	return kinds
}

// BuildOnceWaitEvent converts a proactive Event into the primary
// reminder.OnceWaitEvent dispatched by routeOnceWaitEvent, preserving raw
// EventKind for plain once_wait matching alongside canonical GitHub kinds and
// the optional normalized WatchPR projection.
func BuildOnceWaitEvent(owner Owner, event Event) (reminder.OnceWaitEvent, bool) {
	events := BuildOnceWaitEvents(owner, event)
	if len(events) == 0 {
		return reminder.OnceWaitEvent{}, false
	}
	return events[0], true
}

// BuildOnceWaitEvents produces all matching reminder.OnceWaitEvent subjects for
// one inbound proactive Event (for example, a GitHub workflow_run associated
// with a PR can satisfy watchers on the PR key owner/repo#n, the specific run
// key owner/repo#run:<id>, and the repository key owner/repo).
func BuildOnceWaitEvents(owner Owner, event Event) []reminder.OnceWaitEvent {
	key, ok := matchableSubscriptionKey(event)
	if !ok {
		return appendChannelAndWebhookOnceWaitEvents(owner, event, nil)
	}
	var canonicalKinds []string
	var conclusion string
	if key.SourceType == SubscriptionSourceGitHub {
		canonicalKinds = ResolveGitHubCanonicalEventKinds(event)
		if event.GitHub != nil {
			conclusion = reminder.NormalizeWorkflowConclusion(event.GitHub.Conclusion)
		}
	}
	var watchPR *reminder.WatchPREvent
	if key.SourceType == SubscriptionSourceGitHub && event.GitHub != nil && event.GitHub.Number > 0 {
		watchPR = NormalizeWatchPREvent(event, key)
	} else if key.SourceType == SubscriptionSourceGitHub && event.GitHub == nil {
		watchPR = NormalizeWatchPREvent(event, key)
	}

	primary := reminder.OnceWaitEvent{
		TenantID:          owner.TenantID,
		OwnerActorID:      owner.ActorID,
		Source:            string(key.SourceType),
		Key:               key.NormalizedKey,
		EventKind:         event.Kind,
		EventKinds:        canonicalKinds,
		Conclusion:        conclusion,
		Summary:           event.Summary,
		WebhookEndpointID: event.WebhookEndpointID,
		WatchPR:           watchPR,
	}
	out := []reminder.OnceWaitEvent{primary}
	if key.SourceType != SubscriptionSourceGitHub || event.GitHub == nil {
		return appendChannelAndWebhookOnceWaitEvents(owner, event, out)
	}

	seenKeys := map[string]struct{}{
		strings.ToLower(key.NormalizedKey): {},
	}
	addExtra := func(extraKey string, eventKind string) {
		norm := strings.ToLower(strings.TrimSpace(extraKey))
		if norm == "" {
			return
		}
		if _, exists := seenKeys[norm]; exists {
			return
		}
		seenKeys[norm] = struct{}{}
		out = append(out, reminder.OnceWaitEvent{
			TenantID:          owner.TenantID,
			OwnerActorID:      owner.ActorID,
			Source:            string(SubscriptionSourceGitHub),
			Key:               norm,
			EventKind:         eventKind,
			EventKinds:        canonicalKinds,
			Conclusion:        conclusion,
			Summary:           event.Summary,
			WebhookEndpointID: event.WebhookEndpointID,
		})
	}
	if runKey, ok := githubWorkflowRunKey(event.GitHub); ok {
		addExtra(runKey.NormalizedKey, "workflow_finished")
	}
	if repoKey, err := NormalizeGitHubRepoKey(event.GitHub.Owner, event.GitHub.Repo); err == nil {
		addExtra(repoKey.NormalizedKey, event.Kind)
	}
	return appendChannelAndWebhookOnceWaitEvents(owner, event, out)
}

func githubWorkflowRunKey(ref *GitHubRef) (SubscriptionKey, bool) {
	if ref == nil || ref.WorkflowRunID <= 0 {
		return SubscriptionKey{}, false
	}
	runKey, err := NormalizeGitHubWorkflowRunKey(ref.Owner, ref.Repo, ref.WorkflowRunID)
	if err != nil {
		return SubscriptionKey{}, false
	}
	return runKey, true
}

func (s *Service) routeOnceWaitEvent(ctx context.Context, owner Owner, event Event) (reminder.OnceWaitDispatchResult, error) {
	reminders := s.reminderService()
	if reminders == nil {
		return reminder.OnceWaitDispatchResult{}, nil
	}
	onceWaitEvents := BuildOnceWaitEvents(owner, event)
	if len(onceWaitEvents) == 0 {
		return reminder.OnceWaitDispatchResult{}, nil
	}
	var merged reminder.OnceWaitDispatchResult
	var errs []error
	for _, onceWaitEv := range onceWaitEvents {
		res, err := reminders.TriggerOnceWaitDetailed(ctx, onceWaitEv)
		if err != nil {
			errs = append(errs, err)
		}
		merged.HandledCount += res.HandledCount
		merged.SwallowedCount += res.SwallowedCount
		merged.Triggered = append(merged.Triggered, res.Triggered...)
	}
	return merged, errors.Join(errs...)
}
