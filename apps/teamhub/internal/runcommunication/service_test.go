package runcommunication

import (
	"context"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
)

func TestOnlyExplicitPublicCommunication(t *testing.T) {
	for _, r := range []Request{
		{Action: "reply", Text: " NO_REPLY "}, {Action: "progress", Text: " "},
		{Action: "reply", Text: "x", Receipt: "progress"}, {Action: "reply", Text: "x", Digest: "unexpected"},
		{Action: "decision", Text: "Choose", Options: []string{"One", " One "}},
		{Action: "decision", Text: "Choose"}, {Action: "status", Receipt: "status"},
		{Action: "status", Receipt: "reply", Text: "not a query"}, {Action: "command", Text: "no"},
	} {
		if _, ok := r.validate(); ok {
			t.Fatalf("accepted malformed %s", r.Action)
		}
	}
	for _, r := range []Request{
		{Action: "reply", Text: "Answer"}, {Action: "progress", Text: "Progress"},
		{Action: "decision", Text: "Choose", Options: []string{"One", "Two"}},
		{Action: "status", Receipt: "decision"},
	} {
		if _, ok := r.validate(); !ok {
			t.Fatalf("rejected %s", r.Action)
		}
	}
}

func TestRunCommunicationCannotBorrowAnotherReceipt(t *testing.T) {
	b := agentauth.RunInbox{ContextKey: "scope", ActorID: "agent", TenantID: "tenant", RunID: "run", InboxID: "room:id", RoomID: "id", SourceID: "source"}
	for _, action := range []string{"progress", "decision", "reply"} {
		key := b.ReceiptKey(action)
		for _, change := range []func(*agentauth.RunInbox){
			func(v *agentauth.RunInbox) { v.InboxID = "thread:id" },
			func(v *agentauth.RunInbox) { v.RoomID = "different" },
			func(v *agentauth.RunInbox) { v.ContextKey = "different" },
			func(v *agentauth.RunInbox) { v.RunID = "different" },
			func(v *agentauth.RunInbox) { v.TenantID = "different" },
			func(v *agentauth.RunInbox) { v.ActorID = "different" },
			func(v *agentauth.RunInbox) { v.SourceID = "different" },
		} {
			other := b
			change(&other)
			if other.ReceiptKey(action) == key {
				t.Fatalf("shared %s receipt", action)
			}
		}
		if action != "reply" && key == b.ReceiptKey("reply") {
			t.Fatal("non-final action confirmed a final reply")
		}
	}
}

func TestRunCommunicationRejectsUntrustedScopeBeforeLookup(t *testing.T) {
	ctx := messagecreation.WithRunClaim(context.Background(), "run")
	for _, c := range []*agentcredential.RunTokenClaims{
		nil,
		{RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "read_only_sweep"},
		{RunID: "other", ContextKind: "room", ContextID: "room", PolicyMode: "default"},
		{RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default", ExternalNonOwner: true},
		{RunID: "run", ContextKind: "task", ContextID: "task", PolicyMode: "default"},
		{RunID: "run", ContextKind: "room", ContextID: "room", PolicyMode: "default", AgentActorID: "other"},
	} {
		if c != nil {
			c.TenantID = "tenant"
			c.AgentID = "agent"
			if c.AgentActorID == "" {
				c.AgentActorID = "actor"
			}
		}
		if _, err := agentauth.ResolveRunInbox(ctx, nil, &agentcredential.Principal{TenantID: "tenant", AgentID: "agent", AgentActorID: "actor", RunToken: c}); err == nil {
			t.Fatal("untrusted principal accepted")
		}
	}
}
