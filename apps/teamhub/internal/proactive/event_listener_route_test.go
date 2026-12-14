package proactive

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
)

func TestBuildEventListenerEventsAuthorityWebhookSubjectAndUnwiredSlack(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "tenant_1", ActorID: "actor_owner"}
	grant := &reminder.GrantReference{
		ID:           "grant_1",
		Revision:     7,
		ConnectionID: "conn_1",
		AgentActorID: "actor_agent",
		TenantID:     "tenant_1",
	}

	// P1-01: Grant, ComputerID, EventID, and IsSelfActor propagate into projected events.
	mailEv := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "ev_mail_1",
		Source:       reminder.ListenerGmail,
		Kind:         "message",
		Grant:        grant,
		ComputerID:   "comp_1",
		Actor:        &EventActor{Kind: EventActorHuman, Handle: "sender@example.com", IsSelf: true},
		Mail:         &MailRef{ThreadID: "thr_1", MessageID: "msg_1", Subject: "Invoice"},
		Summary:      "Body text",
	}
	projectedMail := BuildEventListenerEvents(owner, mailEv)
	if len(projectedMail) != 1 {
		t.Fatalf("expected 1 gmail event, got %+v", projectedMail)
	}
	if projectedMail[0].Grant == nil || projectedMail[0].Grant.ConnectionID != "conn_1" || projectedMail[0].Grant.Revision != 7 {
		t.Fatalf("Grant lost during projection: %+v", projectedMail[0].Grant)
	}
	if projectedMail[0].ComputerID != "comp_1" || projectedMail[0].EventID == "" || !projectedMail[0].IsSelfActor {
		t.Fatalf("authority/identity fields lost: %+v", projectedMail[0])
	}

	// P1-04 & P1-10: Webhook without subject_from leaves Subject empty (never promotes delivery ID);
	// webhook with subject_from sets bare Subject (never wh_<id>:<subject>).
	whNoSubject := Event{
		TenantID:          "tenant_1",
		OwnerActorID:      "actor_owner",
		ExternalID:        "wh_0123456789abcdef:delivery_raw_999",
		WebhookEndpointID: "wh_0123456789abcdef",
		Source:            SourceWebhook,
		Kind:              "webhook_call",
		Webhook: &WebhookRef{
			WebhookID:  "wh_0123456789abcdef",
			Adapter:    "standard",
			DeliveryID: "delivery_raw_999",
			SubjectKey: "wh_0123456789abcdef:delivery_raw_999",
		},
		Summary: "Deploy ping",
	}
	projNoSubj := BuildEventListenerEvents(owner, whNoSubject)
	if len(projNoSubj) != 1 {
		t.Fatalf("expected 1 webhook event, got %+v", projNoSubj)
	}
	if projNoSubj[0].Subject != "" {
		t.Fatalf("webhook without subject_from must have empty Subject (never delivery ID), got %q", projNoSubj[0].Subject)
	}

	whBareSubject := Event{
		TenantID:          "tenant_1",
		OwnerActorID:      "actor_owner",
		ExternalID:        "wh_0123456789abcdef:deploy/prod",
		WebhookEndpointID: "wh_0123456789abcdef",
		Source:            SourceWebhook,
		Kind:              "webhook_call",
		Webhook: &WebhookRef{
			WebhookID:   "wh_0123456789abcdef",
			Adapter:     "standard",
			DeliveryID:  "delivery_raw_1000",
			SubjectKey:  "wh_0123456789abcdef:deploy/prod",
			BareSubject: "deploy/prod",
		},
		Summary: "Deploy failed",
	}
	projBareSubj := BuildEventListenerEvents(owner, whBareSubject)
	if len(projBareSubj) != 1 || projBareSubj[0].Subject != "deploy/prod" {
		t.Fatalf("expected bare webhook Subject=deploy/prod, got %+v", projBareSubj)
	}
	rule, err := reminder.ParseEventRuleDSL("webhook.call webhook_id=wh_0123456789abcdef subject=deploy/prod")
	if err != nil {
		t.Fatalf("ParseEventRuleDSL: %v", err)
	}
	if !reminder.MatchEventRule(rule, projBareSubj[0], nil) {
		t.Fatal("expected webhook_id + bare subject rule to match projected webhook event")
	}

	// P1-11: Unwired slack.message and slack.reaction do not project into event listener events.
	for _, kind := range []string{"message", "reaction"} {
		slackUnwired := Event{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_owner",
			ExternalID:   "ev_slack_" + kind,
			Source:       reminder.ListenerSlack,
			Kind:         kind,
			Grant:        grant,
			Slack:        &SlackRef{ChannelID: "C123", Channel: "ops", MessageID: "1.1", EventKind: kind},
			Summary:      "hi",
		}
		if got := BuildEventListenerEvents(owner, slackUnwired); len(got) != 0 {
			t.Fatalf("unwired slack.%s must emit 0 event listener events, got %+v", kind, got)
		}
	}
	slackMention := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "ev_slack_mention",
		Source:       reminder.ListenerSlack,
		Kind:         "mention",
		Grant:        grant,
		Actor:        &EventActor{Kind: EventActorHuman, ID: "U_EXT", Handle: "alice"},
		Slack:        &SlackRef{ChannelID: "C123", Channel: "ops", MessageID: "1.2", EventKind: "mention", IsMention: true},
		Summary:      "check deploy",
	}
	if got := BuildEventListenerEvents(owner, slackMention); len(got) != 1 || got[0].Event != "mention" {
		t.Fatalf("wired slack.mention must emit 1 mention event, got %+v", got)
	}
}

func TestBuildEventListenerEventsCoalescedBurstEvaluatesPerRawEvent(t *testing.T) {
	t.Parallel()

	// P1-09: A sends "deploy", then B sends "hello" on the same thread.
	// CoalesceEvents merges them for triage, but BuildEventListenerEvents must
	// expand back to individual events preserving per-item actor + text so
	// `from=bob contains=deploy` NEVER falsely matches, while `from=bob contains=hello` DOES.
	now := time.Now().UTC()
	t1 := now
	t2 := now.Add(2 * time.Second)
	evA := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "acme/linger#42",
		State:        "comment:1",
		Source:       SourceGitHub,
		Kind:         "issue_comment",
		OccursAt:     &t1,
		Actor:        &EventActor{Kind: EventActorHuman, ID: "1", Handle: "alice"},
		GitHub: &GitHubRef{
			Owner:       "acme",
			Repo:        "linger",
			Number:      42,
			Action:      "created",
			CommentID:   "1",
			CommentBody: "please deploy this",
		},
		Summary: "please deploy this",
	}
	evB := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "acme/linger#42",
		State:        "comment:2",
		Source:       SourceGitHub,
		Kind:         "issue_comment",
		OccursAt:     &t2,
		Actor:        &EventActor{Kind: EventActorHuman, ID: "2", Handle: "bob"},
		GitHub: &GitHubRef{
			Owner:       "acme",
			Repo:        "linger",
			Number:      42,
			Action:      "created",
			CommentID:   "2",
			CommentBody: "hello everyone",
		},
		Summary: "hello everyone",
	}
	merged := CoalesceEvents([]Event{evA, evB})
	if len(merged) != 1 {
		t.Fatalf("expected 1 coalesced event, got %d", len(merged))
	}

	owner := Owner{TenantID: "tenant_1", ActorID: "actor_owner"}
	projected := BuildEventListenerEvents(owner, merged[0])
	if len(projected) != 2 {
		t.Fatalf("expected 2 expanded event listener events, got %d: %+v", len(projected), projected)
	}

	falseRule, _ := reminder.ParseEventRuleDSL("github.comment from=bob contains=deploy")
	bobHelloRule, _ := reminder.ParseEventRuleDSL("github.comment from=bob contains=hello")
	aliceDeployRule, _ := reminder.ParseEventRuleDSL("github.comment from=alice contains=deploy")

	var matchedBobHello, matchedAliceDeploy bool
	for _, ev := range projected {
		if reminder.MatchEventRule(falseRule, ev, nil) {
			t.Fatalf("cross-actor false match on from=bob contains=deploy: %+v", ev)
		}
		if reminder.MatchEventRule(bobHelloRule, ev, nil) {
			matchedBobHello = true
		}
		if reminder.MatchEventRule(aliceDeployRule, ev, nil) {
			matchedAliceDeploy = true
		}
	}
	if !matchedBobHello || !matchedAliceDeploy {
		t.Fatalf("expected both individual rules to match: bobHello=%v aliceDeploy=%v", matchedBobHello, matchedAliceDeploy)
	}
}

func TestBuildEventListenerEventsGitHubRepoCIWorkflowAltSubjectsAndDirtySync(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "tenant_1", ActorID: "actor_owner"}

	// P1-13(a): Repo-level check_run / check_suite / status without PR number stays canonical github CI event.
	repoCheck := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "acme/linger",
		State:        "check_run:fail",
		Source:       SourceGitHub,
		Kind:         "check_run",
		GitHub: &GitHubRef{
			Owner:      "acme",
			Repo:       "linger",
			Number:     0,
			Action:     "completed",
			Conclusion: "failure",
		},
		Summary: "check_run failed",
	}
	repoProj := BuildEventListenerEvents(owner, repoCheck)
	var repoEvents []string
	for _, e := range repoProj {
		if e.Source != "github" || e.Scope != "acme/linger" {
			t.Fatalf("unexpected repo CI projection: %+v", e)
		}
		repoEvents = append(repoEvents, e.Event)
		repoEvents = append(repoEvents, e.Events...)
	}
	if !slices.Contains(repoEvents, "ci_failed") {
		t.Fatalf("expected repo CI event ci_failed, got %v", repoEvents)
	}
	repoCheckSuccess := repoCheck
	repoCheckSuccess.GitHub = &GitHubRef{
		Owner:      "acme",
		Repo:       "linger",
		Number:     0,
		Action:     "completed",
		Conclusion: "success",
	}
	repoSuccessProj := BuildEventListenerEvents(owner, repoCheckSuccess)
	if len(repoSuccessProj) != 1 || repoSuccessProj[0].Event != "ci_finished" {
		t.Fatalf("expected repo check_run success -> ci_finished, got %+v", repoSuccessProj)
	}

	// P1-13(b): PR-linked workflow_run carries PR Subject AND run URL AltSubjects.
	wfPR := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "acme/linger#42",
		State:        "workflow_run:777888",
		Source:       SourceGitHub,
		Kind:         "workflow_run",
		GitHub: &GitHubRef{
			Owner:         "acme",
			Repo:          "linger",
			Number:        42,
			WorkflowRunID: 777888,
			Action:        "completed",
			Conclusion:    "failure",
		},
		Summary: "workflow failed",
	}
	wfProj := BuildEventListenerEvents(owner, wfPR)
	if len(wfProj) == 0 {
		t.Fatal("expected projected workflow_run events")
	}
	for _, e := range wfProj {
		if e.Subject != "acme/linger#42" || !slices.Contains(e.AltSubjects, "acme/linger#run:777888") {
			t.Fatalf("workflow_run missing PR Subject or run AltSubjects: %+v", e)
		}
	}

	// P1-13(c): pull_request synchronize + mergeable_state=dirty emits BOTH pr_pushed and pr_conflicted.
	dirtySync := Event{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_owner",
		ExternalID:   "acme/linger#42",
		State:        "pull_request:synchronize:dirty",
		Source:       SourceGitHub,
		Kind:         "pull_request",
		Actor:        &EventActor{Kind: EventActorHuman, Handle: "contributor"},
		GitHub: &GitHubRef{
			Owner:          "acme",
			Repo:           "linger",
			Number:         42,
			Action:         "synchronize",
			MergeableState: "dirty",
		},
		Summary: "PR synchronized with merge conflict",
	}
	dirtyProj := BuildEventListenerEvents(owner, dirtySync)
	var dirtyEvents []string
	for _, e := range dirtyProj {
		dirtyEvents = append(dirtyEvents, e.Event)
		dirtyEvents = append(dirtyEvents, e.Events...)
	}
	if !slices.Contains(dirtyEvents, "pr_pushed") || !slices.Contains(dirtyEvents, "pr_conflicted") {
		t.Fatalf("expected synchronize+dirty to emit both pr_pushed and pr_conflicted, got %v", dirtyEvents)
	}
}

func TestCoalesceEventsLosslessChunkingPreserves22ndUniqueMatch(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "tenant_1", ActorID: "actor_owner"}
	grant := &reminder.GrantReference{
		ID:           "grant_burst",
		Revision:     1,
		ConnectionID: "conn_burst",
		AgentActorID: "actor_agent",
		TenantID:     "tenant_1",
	}
	baseTime := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)

	// Build 25 distinct events on the same thread where ONLY event #22 matches
	// the listener rule (`github.comment from=bob contains=critical-22`).
	events := make([]Event, 0, 25)
	for i := 1; i <= 25; i++ {
		ts := baseTime.Add(time.Duration(i) * time.Second)
		handle := "alice"
		body := fmt.Sprintf("routine chatter #%d", i)
		if i == 22 {
			handle = "bob"
			body = "please investigate critical-22 right away"
		}
		events = append(events, Event{
			Grant:        grant,
			TenantID:     "tenant_1",
			OwnerActorID: "actor_owner",
			Source:       SourceGitHub,
			ExternalID:   "acme/linger#42",
			State:        fmt.Sprintf("comment:%d", i),
			Kind:         "issue_comment",
			OccursAt:     &ts,
			Actor:        &EventActor{Kind: EventActorHuman, ID: fmt.Sprintf("%d", i), Handle: handle},
			GitHub: &GitHubRef{
				Owner:       "acme",
				Repo:        "linger",
				Number:      42,
				Action:      "created",
				CommentID:   fmt.Sprintf("%d", i),
				CommentBody: body,
			},
			Summary: body,
		})
	}

	chunks := CoalesceEvents(events)
	if len(chunks) != 2 {
		t.Fatalf("expected 2 lossless chunks for 25 same-thread events (21 + 4), got %d", len(chunks))
	}
	if len(chunks[0].FollowUps) != maxCoalescedFollowUps {
		t.Fatalf("chunk[0] FollowUps = %d, want %d", len(chunks[0].FollowUps), maxCoalescedFollowUps)
	}
	if len(chunks[1].FollowUps) != 3 {
		t.Fatalf("chunk[1] FollowUps = %d, want 3 (events #23..#25)", len(chunks[1].FollowUps))
	}
	for ci, chunk := range chunks {
		for _, fu := range chunk.FollowUps {
			if fu.Kind == "coalesced_overflow" {
				t.Fatalf("chunk[%d] must never emit coalesced_overflow: %+v", ci, fu)
			}
		}
	}

	rule, err := reminder.ParseEventRuleDSL("github.comment from=bob contains=critical-22")
	if err != nil {
		t.Fatalf("ParseEventRuleDSL: %v", err)
	}

	totalExpanded := 0
	matched22 := 0
	for _, chunk := range chunks {
		for _, ev := range BuildEventListenerEvents(owner, chunk) {
			totalExpanded++
			if reminder.MatchEventRule(rule, ev, nil) {
				matched22++
			}
		}
	}
	if totalExpanded != 25 {
		t.Fatalf("total expanded events = %d, want 25 (zero drops)", totalExpanded)
	}
	if matched22 != 1 {
		t.Fatalf("expected event #22 to match exactly once across chunks, got %d", matched22)
	}

	// Verify incremental enqueue-style pairwise merging never drops event #22:
	// merging events #1..#21 yields 1 chunk; merging #22 onto that full chunk
	// returns 2 chunks so mergeIntoPendingProactiveEventJobTx starts a fresh job.
	accum := events[0]
	for i := 1; i < 21; i++ {
		step := CoalesceEvents([]Event{accum, events[i]})
		if len(step) != 1 {
			t.Fatalf("event #%d unexpectedly split before cap: got %d chunks", i+1, len(step))
		}
		accum = step[0]
	}
	overflowStep := CoalesceEvents([]Event{accum, events[21]})
	if len(overflowStep) != 2 {
		t.Fatalf("merging event #22 onto full 21-event chunk must split into 2 chunks, got %d", len(overflowStep))
	}
	if overflowStep[1].Actor == nil || overflowStep[1].Actor.Handle != "bob" || overflowStep[1].Summary != "please investigate critical-22 right away" {
		t.Fatalf("chunk[1] lost event #22 metadata: %+v", overflowStep[1])
	}
}

func TestDeriveStableProactiveEventIDPrefersWebhookDedupeKey(t *testing.T) {
	t.Parallel()

	owner := Owner{TenantID: "tenant_1", ActorID: "actor_owner"}
	attempt1 := Event{
		TenantID:          "tenant_1",
		OwnerActorID:      "actor_owner",
		WebhookEndpointID: "wh_0123456789abcdef",
		Source:            SourceWebhook,
		ExternalID:        "wh_0123456789abcdef:std:abc123",
		State:             "std:abc123",
		Kind:              "deploy.failed",
		Summary:           "Deploy failed",
		Webhook: &WebhookRef{
			WebhookID:  "wh_0123456789abcdef",
			Adapter:    "standard",
			DeliveryID: "whd_attempt_1",
			DedupeKey:  "std:abc123",
		},
	}
	attempt2 := attempt1
	attempt2.Webhook = &WebhookRef{
		WebhookID:  "wh_0123456789abcdef",
		Adapter:    "standard",
		DeliveryID: "whd_attempt_2",
		DedupeKey:  "std:abc123",
	}

	ev1, ok1 := BuildEventListenerEvent(owner, attempt1)
	ev2, ok2 := BuildEventListenerEvent(owner, attempt2)
	if !ok1 || !ok2 {
		t.Fatalf("expected both webhook attempts to project: ok1=%v ok2=%v", ok1, ok2)
	}
	if ev1.EventID != "webhook:std:abc123" || ev1.EventID != ev2.EventID {
		t.Fatalf("expected stable signed dedupe EventID across retries, got %q vs %q", ev1.EventID, ev2.EventID)
	}
}
