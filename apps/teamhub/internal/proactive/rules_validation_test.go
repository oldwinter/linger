package proactive

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestUpsertHumanRuleRejectsNULAndOverlongChangeNote(t *testing.T) {
	t.Parallel()

	svc := &Service{}
	owner := Owner{TenantID: "ten_1", ActorID: "act_1"}

	if _, err := svc.UpsertHumanRuleReplacing(context.Background(), owner, "", "Always summarize risks first", "bad\x00note"); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("expected ErrInvalidRule for NUL changeNote, got %v", err)
	}
	if _, err := svc.UpsertHumanRuleReplacing(context.Background(), owner, "", "Always summarize risks first", strings.Repeat("n", 4001)); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("expected ErrInvalidRule for 4001-rune changeNote, got %v", err)
	}
	if _, err := svc.UpsertHumanRuleReplacing(context.Background(), owner, "pr_\x00bad", "Always summarize risks first", "clean note"); !errors.Is(err, ErrInvalidRule) {
		t.Fatalf("expected ErrInvalidRule for NUL replaceRuleID, got %v", err)
	}
}

func TestActInputAndHerdrCoreConditionRejectNULBytes(t *testing.T) {
	t.Parallel()

	base := ActInput{
		RuleID:          "pr_1",
		EventSource:     "gmail",
		EventExternalID: "msg_1",
		EventAccount:    "acct_1",
		Title:           "Follow up",
		Brief:           "Review attachment",
	}
	if !base.valid() {
		t.Fatal("expected clean ActInput to be valid")
	}

	svc := &Service{}
	for name, mutate := range map[string]func(*ActInput){
		"rule_id":           func(a *ActInput) { a.RuleID = "pr_\x001" },
		"event_source":      func(a *ActInput) { a.EventSource = "custom\x00src" },
		"event_external_id": func(a *ActInput) { a.EventExternalID = "ext\x00b2" },
		"event_account":     func(a *ActInput) { a.EventAccount = "acct\x001" },
		"title":             func(a *ActInput) { a.Title = "bad\x00title" },
		"brief":             func(a *ActInput) { a.Brief = "bad\x00brief" },
		"invalid_utf8":      func(a *ActInput) { a.EventSource = "custom\xffsrc" },
	} {
		t.Run("act_"+name, func(t *testing.T) {
			in := base
			mutate(&in)
			if in.valid() {
				t.Fatalf("ActInput with NUL/invalid UTF-8 in %s must not be valid", name)
			}
			if _, err := svc.Act(context.Background(), nil, "", in); !errors.Is(err, ErrInvalidRule) {
				t.Fatalf("Service.Act with bad %s = %v, want ErrInvalidRule", name, err)
			}
		})
	}

	for name, cond := range map[string]*HerdrCoreRuleCondition{
		"machine":      {Machine: "mac\x00bad"},
		"cwd":          {Cwd: "/tmp\x00x"},
		"app":          {App: "codex\x00bad"},
		"label_key":    {Labels: map[string]string{"herdr.\x00space": "work"}},
		"label_value":  {Labels: map[string]string{"herdr.space": "work\x00bad"}},
		"invalid_utf8": {Cwd: "/tmp/\xff"},
	} {
		t.Run("herdr_core_"+name, func(t *testing.T) {
			if _, err := cond.Normalize(); !errors.Is(err, ErrInvalidRule) {
				t.Fatalf("HerdrCoreRuleCondition.Normalize(%s) = %v, want ErrInvalidRule", name, err)
			}
		})
	}
}
