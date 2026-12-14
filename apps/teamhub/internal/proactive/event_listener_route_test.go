package proactive

import (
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
