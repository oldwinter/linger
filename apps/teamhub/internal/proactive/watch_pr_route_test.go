package proactive

import (
	"slices"
	"testing"
)

func TestNormalizeWatchPREventMappings(t *testing.T) {
	t.Parallel()
	key := SubscriptionKey{
		SourceType:    SubscriptionSourceGitHub,
		NormalizedKey: "oldwinter/linger#42",
	}

	cases := []struct {
		name        string
		event       Event
		wantKind    string
		wantSHA     string
		wantReview  string
		wantConf    bool
		wantNil     bool
		wantActorID string
	}{
		{
			name: "canonical_ci_failed_passthrough",
			event: Event{
				Source: SourceGitHub,
				Kind:   "ci_failed",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, HeadSHA: "ABCDEF1"},
			},
			wantKind: "ci_failed",
			wantSHA:  "abcdef1",
		},
		{
			name: "pull_request_synchronize_maps_to_pr_pushed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "pull_request",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "synchronize", HeadSHA: "2222222"},
			},
			wantKind: "pr_pushed",
			wantSHA:  "2222222",
		},
		{
			name: "pull_request_closed_merged_maps_to_pr_merged",
			event: Event{
				Source: SourceGitHub,
				Kind:   "pull_request",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "closed", Merged: true, HeadSHA: "3333333"},
			},
			wantKind: "pr_merged",
			wantSHA:  "3333333",
		},
		{
			name: "pull_request_closed_unmerged_maps_to_pr_closed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "pull_request",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "closed", Merged: false},
			},
			wantKind: "pr_closed",
		},
		{
			name: "pull_request_dirty_maps_to_pr_conflicted",
			event: Event{
				Source: SourceGitHub,
				Kind:   "pull_request",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "edited", MergeableState: "dirty", HeadSHA: "4444444"},
			},
			wantKind: "pr_conflicted",
			wantSHA:  "4444444",
			wantConf: true,
		},
		{
			name: "check_run_completed_failure_maps_to_ci_failed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "check_run",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "completed", Conclusion: "failure", HeadSHA: "5555555"},
			},
			wantKind: "ci_failed",
			wantSHA:  "5555555",
		},
		{
			name: "check_run_completed_success_maps_to_non_terminal_ci_finished",
			event: Event{
				Source: SourceGitHub,
				Kind:   "check_run",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "completed", Conclusion: "success", HeadSHA: "5555556"},
			},
			wantKind: "ci_finished",
			wantSHA:  "5555556",
		},
		{
			name: "check_run_completed_skipped_maps_to_ci_finished_not_ci_passed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "check_run",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "completed", Conclusion: "skipped", HeadSHA: "5555557"},
			},
			wantKind: "ci_finished",
			wantSHA:  "5555557",
		},
		{
			name: "check_suite_completed_neutral_maps_to_ci_finished_not_ci_passed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "check_suite",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "completed", Conclusion: "neutral", HeadSHA: "5555558"},
			},
			wantKind: "ci_finished",
			wantSHA:  "5555558",
		},
		{
			name: "workflow_run_completed_skipped_maps_to_ci_finished_not_ci_passed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "workflow_run",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "completed", Conclusion: "skipped", HeadSHA: "5555559"},
			},
			wantKind: "ci_finished",
			wantSHA:  "5555559",
		},
		{
			name: "check_suite_completed_success_maps_to_ci_passed",
			event: Event{
				Source: SourceGitHub,
				Kind:   "check_suite",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "completed", Conclusion: "success", HeadSHA: "6666666"},
			},
			wantKind: "ci_passed",
			wantSHA:  "6666666",
		},
		{
			name: "workflow_run_in_progress_ignored",
			event: Event{
				Source: SourceGitHub,
				Kind:   "workflow_run",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "in_progress"},
			},
			wantNil: true,
		},
		{
			name: "pull_request_review_submitted_maps_to_review",
			event: Event{
				Source: SourceGitHub,
				Kind:   "pull_request_review",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "submitted", ReviewState: "changes_requested", CommentBody: "fix it"},
				Actor:  &EventActor{Kind: EventActorHuman, ID: "99", Handle: "reviewer1", DisplayName: "Reviewer One"},
			},
			wantKind:    "review",
			wantReview:  "changes_requested",
			wantActorID: "99",
		},
		{
			name: "pull_request_review_comment_maps_to_review_comment",
			event: Event{
				Source: SourceGitHub,
				Kind:   "pull_request_review_comment",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "created", HeadSHA: "7777777", CommentBody: "nit"},
			},
			wantKind: "review_comment",
			wantSHA:  "7777777",
		},
		{
			name: "issue_comment_maps_to_comment",
			event: Event{
				Source: SourceGitHub,
				Kind:   "issue_comment",
				GitHub: &GitHubRef{Owner: "oldwinter", Repo: "linger", Number: 42, Action: "created", CommentBody: "please change"},
			},
			wantKind: "comment",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := NormalizeWatchPREvent(tc.event, key)
			if tc.wantNil {
				if got != nil {
					t.Fatalf("expected nil, got %+v", got)
				}
				return
			}
			if got == nil {
				t.Fatalf("expected non-nil WatchPREvent")
			}
			if got.EventKind != tc.wantKind || got.HeadSHA != tc.wantSHA || got.ReviewState != tc.wantReview || got.HasConflict != tc.wantConf {
				t.Fatalf("got %+v, want kind=%q sha=%q review=%q conflict=%v", got, tc.wantKind, tc.wantSHA, tc.wantReview, tc.wantConf)
			}
			if tc.wantActorID != "" && got.ActorID != tc.wantActorID {
				t.Fatalf("actorID=%q, want %q", got.ActorID, tc.wantActorID)
			}
		})
	}
}

func TestBuildOnceWaitEventsMapsPullRequestOpenedAndReopenedToPROpened(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "tenant_1", ActorID: "actor_owner"}
	for _, action := range []string{"opened", "reopened"} {
		ev := Event{
			Source: SourceGitHub,
			Kind:   "pull_request",
			GitHub: &GitHubRef{
				Owner:  "oldwinter",
				Repo:   "linger",
				Number: 42,
				Action: action,
			},
		}
		waits := BuildOnceWaitEvents(owner, ev)
		if len(waits) == 0 {
			t.Fatalf("action=%q produced no once-wait events", action)
		}
		found := false
		for _, w := range waits {
			if slices.Contains(w.EventKinds, "pr_opened") {
				found = true
			}
		}
		if !found {
			t.Fatalf("action=%q expected canonical event kind pr_opened, got %+v", action, waits)
		}
	}
}
